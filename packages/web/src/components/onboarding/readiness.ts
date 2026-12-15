import type { AgentConfig, ChatEngine, DeviceSummary, ImportScan, Project } from '@starhive/protocol'

import type { ApiClient } from '../../api/client'
import { humanError } from '../../lib/errors'
import { engineState, pickerEngines } from '../chat/chatCache'

export function scanNeedsSecret(scan: ImportScan): boolean {
  if (scan.model?.needsSecret === true) return true
  return scan.mcp.some(
    server =>
      server.transport.type !== 'stdio' &&
      (server.transport.headers ?? []).some(header => 'needsSecret' in header.value),
  )
}

export interface OnboardingReadiness {
  onlineDevices: DeviceSummary[]
  targetDevice: DeviceSummary | undefined
  readyEngines: ChatEngine[]
  step1Done: boolean
  step2Done: boolean
  step3Done: boolean
  allReady: boolean
}

export function computeOnboardingReadiness(params: {
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  enabledEnginesByDevice?: Record<string, ReadonlySet<ChatEngine>>
  preferredDeviceId?: string
}): OnboardingReadiness {
  const onlineDevices = params.devices.filter(device => device.status === 'online')
  const targetDevice =
    (params.preferredDeviceId !== undefined
      ? onlineDevices.find(device => device.deviceId === params.preferredDeviceId)
      : undefined) ?? onlineDevices[0]
  const deviceReady = targetDevice !== undefined && targetDevice.status === 'online'
  const enabledEngines =
    targetDevice !== undefined ? params.enabledEnginesByDevice?.[targetDevice.deviceId] : undefined
  const readyEngines = deviceReady
    ? pickerEngines(targetDevice, enabledEngines).filter(
        eng => engineState(targetDevice, eng) === 'ready',
      )
    : []

  const step1Done = onlineDevices.length > 0
  const step2Done = params.projects.length > 0
  const step3Done = readyEngines.length > 0
  return {
    onlineDevices,
    targetDevice,
    readyEngines,
    step1Done,
    step2Done,
    step3Done,
    allReady: step1Done && step2Done && step3Done,
  }
}

export async function importLocalAgentConfig(params: {
  api: ApiClient | undefined
  deviceId: string | undefined
  successMessage?: string
  onToast?: (message: string) => void
  onOpenAgentConfig?: () => void
  onNeedsSecret?: (ctx: {
    scan: ImportScan
    config: AgentConfig
    expectedRev: number
    deviceId: string
  }) => void
}): Promise<boolean> {
  if (params.api === undefined || params.deviceId === undefined) {
    params.onOpenAgentConfig?.()
    return false
  }
  try {
    const [current, scan] = await Promise.all([
      params.api.getAgentConfig(),
      params.api.scanAgentConfigImport({ deviceId: params.deviceId }),
    ])
    const hasAnything =
      scan.model !== undefined ||
      scan.instructions !== undefined ||
      scan.skills.length > 0 ||
      scan.mcp.length > 0 ||
      scan.agents.length > 0
    if (!hasAnything) {
      params.onToast?.('未在本机扫描到可导入的 AI 引擎配置，请在设置页手动添加')
      params.onOpenAgentConfig?.()
      return false
    }
    if (scanNeedsSecret(scan)) {
      if (params.onNeedsSecret !== undefined) {
        params.onToast?.('检测到本机配置缺少 API Key，请补填后完成导入')
        params.onNeedsSecret({
          scan,
          config: current.config,
          expectedRev: current.config.rev,
          deviceId: params.deviceId,
        })
      } else {
        params.onToast?.('检测到本机配置缺少 API Key，请在设置页补填后完成导入')
        params.onOpenAgentConfig?.()
      }
      return false
    }
    await params.api.applyAgentConfigImport({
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
    params.onToast?.(params.successMessage ?? '已一键导入本机 Agent 配置')
    return true
  } catch (error) {
    params.onToast?.(`导入本机配置失败：${humanError(error)}`)
    return false
  }
}
