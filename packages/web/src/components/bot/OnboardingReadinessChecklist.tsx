import type { ChatEngine, DeviceSummary, Project } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import type { ApiClient } from '../../api/client'
import { KIND_LABEL } from '../../copy'
import { humanError } from '../../lib/errors'
import { Button } from '../../ui'
import { engineState, pickerEngines } from '../chat/chatCache'

export interface OnboardingReadinessChecklistProps {
  api?: ApiClient
  rootDeviceId: string
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  enabledEnginesByDevice?: Record<string, ReadonlySet<ChatEngine>>
  canWrite: boolean
  onToast: (message: string) => void
  onOpenFolder?: (deviceId: string) => void
  onOpenSettings?: () => void
}

/** 3 步就绪检查清单（设备在线 → 添加项目 → 引擎就绪 + 一键导入本机配置）。 */
export function OnboardingReadinessChecklist(props: OnboardingReadinessChecklistProps): ReactNode {
  const { api, rootDeviceId, devices, projects, canWrite, onToast } = props
  const [importingConfig, setImportingConfig] = useState(false)

  const onlineDevices = devices.filter(d => d.status === 'online')
  const onlineCount = onlineDevices.length
  const targetDevice = onlineDevices.find(d => d.deviceId === rootDeviceId) ?? onlineDevices[0]
  const enabledEngines =
    targetDevice !== undefined ? props.enabledEnginesByDevice?.[targetDevice.deviceId] : undefined
  const readyEngines =
    targetDevice !== undefined
      ? pickerEngines(targetDevice, enabledEngines).filter(eng => engineState(targetDevice, eng) === 'ready')
      : []

  const step1Done = onlineCount > 0
  const step2Done = projects.length > 0
  const step3Done = readyEngines.length > 0

  const handleImportLocalConfig = async (): Promise<void> => {
    const devId = targetDevice?.deviceId ?? rootDeviceId
    if (api === undefined || !devId || importingConfig) {
      props.onOpenSettings?.()
      return
    }
    setImportingConfig(true)
    try {
      const [current, scan] = await Promise.all([
        api.getAgentConfig(),
        api.scanAgentConfigImport({ deviceId: devId }),
      ])
      const hasAnything =
        scan.model !== undefined ||
        scan.instructions !== undefined ||
        scan.skills.length > 0 ||
        scan.mcp.length > 0 ||
        scan.agents.length > 0
      if (!hasAnything) {
        onToast('未在本机发现可导入的配置，请在设置页手动配置')
        props.onOpenSettings?.()
        return
      }
      await api.applyAgentConfigImport({
        scanId: scan.scanId,
        expectedRev: current.config.rev,
        scope: 'global',
        selection: {
          ...(scan.model !== undefined ? { model: true } : {}),
          ...(scan.instructions !== undefined ? { instructions: true } : {}),
          ...(scan.skills.length > 0 ? { skills: scan.skills.map(s => ({ id: s.id })) } : {}),
          ...(scan.mcp.length > 0 ? { mcp: scan.mcp.map(m => ({ id: m.id })) } : {}),
          ...(scan.agents.length > 0 ? { agents: scan.agents.map(a => ({ id: a.id })) } : {}),
        },
      })
      onToast('已一键导入本机配置')
    } catch (error) {
      onToast(`导入本机配置失败：${humanError(error)}`)
    } finally {
      setImportingConfig(false)
    }
  }

  const cardStyle = {
    border: '1px solid var(--border-subtle, rgba(127,127,127,0.16))',
    borderRadius: 8,
    padding: '8px 10px',
    display: 'flex',
    flexDirection: 'column' as const,
    gap: 6,
  }

  return (
    <div
      data-testid="onboarding-readiness-checklist"
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
        gap: 8,
        fontSize: 12,
      }}
    >
      <div data-testid="onboarding-step-device" style={cardStyle}>
        <div style={{ fontWeight: 600 }}>{step1Done ? '✓ 1. 设备在线' : '1. 设备在线'}</div>
        <div style={{ fontSize: 11, opacity: 0.78 }}>
          {step1Done
            ? `已连接 ${onlineCount} 台在线设备（${onlineDevices[0]!.hostname}${onlineCount > 1 ? ' 等' : ''}）`
            : '尚未检测到在线设备，可添加远程机器'}
        </div>
      </div>

      <div data-testid="onboarding-step-project" style={cardStyle}>
        <div style={{ fontWeight: 600 }}>{step2Done ? '✓ 2. 添加项目' : '2. 添加项目'}</div>
        <div style={{ fontSize: 11, opacity: 0.78 }}>
          {step2Done
            ? `已添加 ${projects.length} 个项目，可直接派发任务`
            : '添加代码仓库或工作目录，开始并行协作'}
        </div>
        {!step2Done && props.onOpenFolder !== undefined && targetDevice !== undefined ? (
          <div>
            <Button
              variant="primary"
              disabled={!canWrite}
              onClick={() => props.onOpenFolder?.(targetDevice.deviceId)}
              data-testid="onboarding-add-project-btn"
            >
              添加项目
            </Button>
          </div>
        ) : null}
      </div>

      <div data-testid="onboarding-step-engine" style={cardStyle}>
        <div style={{ fontWeight: 600 }}>{step3Done ? '✓ 3. 引擎就绪' : '3. 引擎就绪'}</div>
        <div style={{ fontSize: 11, opacity: 0.78 }}>
          {step3Done
            ? `已就绪：${readyEngines.map(eng => KIND_LABEL[eng]).join('、')}`
            : '未检测到可用引擎，可一键导入本机已有配置'}
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {!step3Done ? (
            <Button
              variant="primary"
              disabled={!step1Done || !canWrite || importingConfig}
              onClick={() => void handleImportLocalConfig()}
              data-testid="onboarding-import-local-config"
            >
              {importingConfig ? '导入中…' : '一键导入本机配置'}
            </Button>
          ) : null}
          {props.onOpenSettings !== undefined ? (
            <Button onClick={props.onOpenSettings} data-testid="onboarding-open-settings-btn">
              {step3Done ? '管理配置' : '手动配置'}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
