import type {
  BotScopedSubtasks,
  DeviceSummary,
  Project,
  ScenarioFlow,
  TaskTriggerRecord,
} from '@starhive/protocol'

export interface BotUiHostDeviceProjection {
  deviceId: string
  hostname: string
  status: DeviceSummary['status']
  os: string
  arch: string
  version: string
  lastSeenAt: string | null
  tailnet?: {
    ip: string
    dnsName: string
    online: boolean
  }
  engines?: DeviceSummary['engines']
  linkMode?: DeviceSummary['linkMode']
  metrics?: DeviceSummary['metrics']
}

export interface BotUiHostMetaInput {
  tasks: BotScopedSubtasks['tasks']
  decisions: BotScopedSubtasks['decisions']
  confirmations: BotScopedSubtasks['confirmations']
  flows: readonly ScenarioFlow[]
  triggers?: readonly TaskTriggerRecord[]
  devices?: readonly DeviceSummary[]
  scopedProjects: readonly Project[]
  memorySummary?: string
}

export interface BotUiHostMeta extends Record<string, unknown> {
  tasks: BotScopedSubtasks['tasks']
  decisions: BotScopedSubtasks['decisions']
  confirmations: BotScopedSubtasks['confirmations']
  flows: readonly ScenarioFlow[]
  triggers: readonly TaskTriggerRecord[]
  devices: BotUiHostDeviceProjection[]
  scopedProjects: Array<{ deviceId: string; path: string }>
  memorySummary: string
}

/** 将 DeviceSummary 映射为 Bot UI L1 `hostState.meta.devices` 只读投影（桌面端与移动端共用）。 */
export function projectHostMetaDevice(device: DeviceSummary): BotUiHostDeviceProjection {
  return {
    deviceId: device.deviceId,
    hostname: device.hostname,
    status: device.status,
    os: device.os,
    arch: device.arch,
    version: device.version,
    lastSeenAt: device.lastSeenAt,
    ...(device.tailnet !== undefined
      ? {
          tailnet: {
            ip: device.tailnet.ip,
            dnsName: device.tailnet.name,
            online: device.status === 'online',
          },
        }
      : {}),
    ...(device.engines !== undefined ? { engines: device.engines } : {}),
    ...(device.linkMode !== undefined ? { linkMode: device.linkMode } : {}),
    ...(device.metrics !== undefined ? { metrics: device.metrics } : {}),
  }
}

/** 构造桌面端与移动端一致的 Bot UI L1 `hostState.meta` 投影对象。 */
export function buildBotUiHostMeta(input: BotUiHostMetaInput): BotUiHostMeta {
  return {
    tasks: input.tasks,
    decisions: input.decisions,
    confirmations: input.confirmations,
    flows: input.flows,
    triggers: input.triggers ?? [],
    devices: (input.devices ?? []).map(projectHostMetaDevice),
    scopedProjects: input.scopedProjects.map(p => ({ deviceId: p.deviceId, path: p.path })),
    memorySummary: input.memorySummary ?? '',
  }
}
