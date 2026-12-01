import type { DeviceSummary, Project, SessionInfo } from '@starhive/protocol'

import {
  groupSessions,
  type ProjectSessionGroup,
  type ProjectSuggestion,
  type SessionGroups,
} from '../projects'
import {
  projectKeysOf,
  type SessionsFreshness,
  type WorkspaceState,
  type WorkspaceV2State,
} from './layout'

export function selectSessionsFreshness(
  state: WorkspaceV2State,
  deviceId: string,
): SessionsFreshness {
  return state.sessions[deviceId]?.freshness ?? 'unloaded'
}

/** 按设备重算归属（不缓存，项目移除后自动由剩余项目/父项目接管）。 */
export function selectDeviceGroups(state: WorkspaceV2State, deviceId: string): SessionGroups {
  const device = state.devices.find(item => item.deviceId === deviceId)
  if (device === undefined) return { groups: [], loose: [], suggestions: [] }
  const sessions = state.sessions[deviceId]?.sessions ?? []
  return groupSessions(sessions, state.projects, device)
}

export interface DeviceGroups extends SessionGroups {
  device: DeviceSummary
}

export function selectAllGroups(state: WorkspaceV2State): DeviceGroups[] {
  return state.devices.map(device => ({
    device,
    ...groupSessions(state.sessions[device.deviceId]?.sessions ?? [], state.projects, device),
  }))
}

export function selectProjectGroups(
  state: WorkspaceV2State,
  deviceId: string,
): ProjectSessionGroup[] {
  return selectDeviceGroups(state, deviceId).groups
}

export function selectLooseSessions(state: WorkspaceV2State, deviceId: string): SessionInfo[] {
  return selectDeviceGroups(state, deviceId).loose
}

export function selectProjectSuggestions(
  state: WorkspaceV2State,
  deviceId: string,
): ProjectSuggestion[] {
  return selectDeviceGroups(state, deviceId).suggestions
}

export function selectProjectsForDevice(state: WorkspaceV2State, deviceId: string): Project[] {
  return state.projects.filter(project => project.deviceId === deviceId)
}

export function selectProjectWorkspace(
  state: WorkspaceV2State,
  key: string,
): WorkspaceState | undefined {
  return state.workspaces[key]
}

/** 项目已不在 hub 列表、但有本地草稿的工作区。 */
export function selectOrphanWorkspaces(
  state: WorkspaceV2State,
): Array<{ key: string; workspace: WorkspaceState }> {
  const projectKeys = projectKeysOf(state.projects)
  return Object.entries(state.workspaces)
    .filter(([key, workspace]) => !projectKeys.has(key) && workspace.localReason !== undefined)
    .map(([key, workspace]) => ({ key, workspace }))
}

export function selectActiveWorkspace(state: WorkspaceV2State): WorkspaceState | undefined {
  return state.active?.type === 'project' ? state.workspaces[state.active.key] : undefined
}
