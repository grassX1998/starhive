import {
  foldPlanMissionTasks,
  isSubtaskSummary,
  type ChatSummary,
  type DeviceSummary,
} from '@starhive/protocol'

import { basename } from '../../copy'
import type { DeviceGroups } from '../../state/workspaceState'

export interface DeviceListProjectItem {
  key: string
  path: string
  name: string
  duplicateName: boolean
  activeTasksCount: number
}

export interface DeviceListItem {
  deviceId: string
  device: DeviceSummary
  offline: boolean
  osLabel: string
  projects: DeviceListProjectItem[]
  looseCount: number
}

export function formatDeviceOsLabel(os: string): string {
  const lower = os.toLowerCase()
  if (lower.includes('darwin') || lower.includes('mac')) return 'macOS'
  if (lower.includes('win')) return 'Windows'
  if (lower.includes('android')) return 'Android'
  return 'Linux'
}

export function formatDeviceVersion(version: string): string {
  const trimmed = version.trim()
  if (trimmed === '') return ''
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`
}

/**
 * 纯设备/节点侧栏列表选择器：
 * - 严格按在线状态（在线优先）+ 主机名字母序稳定排列，不依赖任何 Host Agent 聊天活跃度；
 * - 汇总每台设备下的托管项目及活跃任务数，供「设备 / 节点」Tab 直接展示。
 */
export function selectSidebarDevicesList(options: {
  groups: readonly DeviceGroups[]
  projectChats?: Record<string, ChatSummary[]>
}): DeviceListItem[] {
  const { groups, projectChats } = options

  const projectNameCounts = new Map<string, number>()
  for (const group of groups) {
    for (const proj of group.groups) {
      const name = basename(proj.path)
      projectNameCounts.set(name, (projectNameCounts.get(name) ?? 0) + 1)
    }
  }

  const items: DeviceListItem[] = groups.map(group => {
    const device = group.device
    const offline = device.status !== 'online'
    const projects: DeviceListProjectItem[] = group.groups
      .map(proj => {
        const name = basename(proj.path)
        const chats = (projectChats?.[proj.key] ?? []).filter(
          c => c.archived !== true && !isSubtaskSummary(c),
        )
        const activeTasksCount = foldPlanMissionTasks(chats, {
          skipArchived: true,
          getDeviceId: () => device.deviceId,
        }).items.length
        return {
          key: proj.key,
          path: proj.path,
          name,
          duplicateName: (projectNameCounts.get(name) ?? 0) > 1,
          activeTasksCount,
        }
      })
      .sort((a, b) => {
        const nameDiff = a.name.localeCompare(b.name)
        return nameDiff !== 0 ? nameDiff : a.path.localeCompare(b.path)
      })

    return {
      deviceId: device.deviceId,
      device,
      offline,
      osLabel: formatDeviceOsLabel(device.os),
      projects,
      looseCount: group.loose.length,
    }
  })

  items.sort((a, b) => {
    if (a.offline !== b.offline) return a.offline ? 1 : -1
    const hostDiff = a.device.hostname.localeCompare(b.device.hostname)
    if (hostDiff !== 0) return hostDiff
    return a.deviceId.localeCompare(b.deviceId)
  })

  return items
}
