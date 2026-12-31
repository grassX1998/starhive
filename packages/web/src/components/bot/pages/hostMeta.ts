import {
  foldPlanMissionTasks,
  type BotScopedSubtasks,
  type DeviceSummary,
  type HostAgentTaskDigest,
  type PlanMissionCompositeKind,
  type PlanMissionFace,
  type Project,
  type ScenarioFlow,
  type TaskTriggerRecord,
} from '@starhive/protocol'

import { computeHostTaskOverviewCounts, type HostTaskCounts } from '../../hostAgent/taskDigestStatus'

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

/** Bot UI 沙箱 `hostState.meta.tasks` / `topLevelTasks` 统一单卡折叠投影。 */
export interface BotUiFoldedTask extends HostAgentTaskDigest {
  compositeKind: PlanMissionCompositeKind
  defaultFace?: PlanMissionFace
  boundMission?: HostAgentTaskDigest
  stageChildren: HostAgentTaskDigest[]
  isRunning: boolean
  isBlocked: boolean
  pendingApprovalsCount: number
  runningChildrenCount: number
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
  /** 已折叠 Plan↔Mission 复合条目与阶段子任务的顶层任务视图（默认单卡，消除自定义看板双卡）。 */
  tasks: BotUiFoldedTask[]
  /** 与 `tasks` 一致的显式顶层折叠视图别名。 */
  topLevelTasks: BotUiFoldedTask[]
  /** 折叠前的原始平铺任务摘要（供需要按子阶段/Mission ID 直接索引的高级页面使用）。 */
  rawTasks: BotScopedSubtasks['tasks']
  /** 与 Bot 概览 KPI 完全一致的折叠后聚合计数。 */
  taskCounts: HostTaskCounts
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

/** 复用 `@starhive/protocol` 唯一折叠器将原始任务列表投影为 Bot UI 单卡折叠任务列表。 */
export function foldBotUiHostTasks(tasks: readonly HostAgentTaskDigest[]): BotUiFoldedTask[] {
  const folded = foldPlanMissionTasks(tasks)
  return folded.items.map(item => {
    const base = item.primary
    const boundMission = item.kind === 'composite' ? item.mission : undefined
    return {
      ...base,
      ...(boundMission !== undefined ? { managedMissionId: boundMission.chatId } : {}),
      ...(item.missionProgress !== undefined ? { missionProgress: item.missionProgress } : {}),
      ...(base.blockedKind === undefined && item.blockedKind !== undefined
        ? {
            blockedKind: item.blockedKind,
            ...(item.blockedSummary !== undefined ? { blockedSummary: item.blockedSummary } : {}),
          }
        : {}),
      updatedAt: item.updatedAt ?? base.updatedAt,
      compositeKind: item.kind,
      ...(item.defaultFace !== undefined ? { defaultFace: item.defaultFace } : {}),
      ...(boundMission !== undefined ? { boundMission } : {}),
      stageChildren: item.children,
      isRunning: item.isRunning,
      isBlocked: item.isBlocked,
      pendingApprovalsCount: item.pendingApprovalsCount,
      runningChildrenCount: item.runningChildrenCount,
    }
  })
}

/** 构造桌面端与移动端一致的 Bot UI L1 `hostState.meta` 投影对象。 */
export function buildBotUiHostMeta(input: BotUiHostMetaInput): BotUiHostMeta {
  const topLevelTasks = foldBotUiHostTasks(input.tasks)
  const taskCounts = computeHostTaskOverviewCounts(input.tasks, input.confirmations)
  return {
    tasks: topLevelTasks,
    topLevelTasks,
    rawTasks: input.tasks,
    taskCounts,
    decisions: input.decisions,
    confirmations: input.confirmations,
    flows: input.flows,
    triggers: input.triggers ?? [],
    devices: (input.devices ?? []).map(projectHostMetaDevice),
    scopedProjects: input.scopedProjects.map(p => ({ deviceId: p.deviceId, path: p.path })),
    memorySummary: input.memorySummary ?? '',
  }
}
