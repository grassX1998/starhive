import { isHiddenSystemWorkspacePath, type Project } from '@starhive/protocol'

import { parseProjectKey } from '../projects'
import {
  applyWorkspacePatch,
  createWorkspaceState,
  keyForProject,
  projectKeysOf,
  type DeviceSessionSnapshot,
  type LocalWorkspaceReason,
  type ProjectsSyncState,
  type WorkspaceState,
  type WorkspaceV2Action,
  type WorkspaceV2State,
} from './layout'

function firstProjectKey(projects: readonly Project[]): string | undefined {
  const first = projects[0]
  return first === undefined ? undefined : keyForProject(first)
}

function localReasonForKey(
  state: WorkspaceV2State,
  key: string,
  removedDevices: ReadonlySet<string>,
): LocalWorkspaceReason {
  const ref = parseProjectKey(key)
  if (ref === undefined) return 'removed'
  if (removedDevices.has(ref.deviceId)) return 'device-deleted'
  const device = state.devices.find(item => item.deviceId === ref.deviceId)
  if (device === undefined) return state.devices.length === 0 ? 'removed' : 'device-deleted'
  return device.status === 'online' ? 'removed' : 'device-offline'
}

interface ReconcileOptions {
  /** 项目列表是否可信；不可信时只处理明确删除的设备，不清理未知工作区。 */
  authoritative: boolean
  removedDevices?: ReadonlySet<string>
}

/**
 * 项目列表、设备删除与 active 的统一幂等对账。
 *
 * - 干净工作区在项目消失后直接清理；有草稿的保留为游离工作区（不自动加回 hub）。
 * - 项目移除后归属不在状态里缓存，selectors 会用剩余项目重算（父项目自然接管）。
 */
function isActiveHiddenTaskWorkspace(
  state: WorkspaceV2State,
  key: string,
  workspaces: Record<string, WorkspaceState>,
  removedDevices: ReadonlySet<string>,
): boolean {
  const ref = parseProjectKey(key)
  if (ref === undefined || !isHiddenSystemWorkspacePath(ref.path)) return false
  if (removedDevices.has(ref.deviceId)) return false
  if (!state.devices.some(device => device.deviceId === ref.deviceId)) return false
  return typeof workspaces[key]?.activeChatId === 'string' && workspaces[key].activeChatId.length > 0
}

function reconcile(state: WorkspaceV2State, options: ReconcileOptions): WorkspaceV2State {
  const projectKeys = projectKeysOf(state.projects)
  const removedDevices = options.removedDevices ?? new Set<string>()
  const workspaces: Record<string, WorkspaceState> = { ...state.workspaces }

  for (const [key, workspace] of Object.entries(workspaces)) {
    const ref = parseProjectKey(key)
    if (ref === undefined || !removedDevices.has(ref.deviceId)) continue
    if (workspace.dirty) {
      workspaces[key] = { ...workspace, localReason: 'device-deleted' }
    } else {
      delete workspaces[key]
    }
  }

  if (options.authoritative) {
    for (const [key, workspace] of Object.entries(workspaces)) {
      if (projectKeys.has(key)) continue
      if (
        state.active?.type === 'project' &&
        state.active.key === key &&
        isActiveHiddenTaskWorkspace(state, key, workspaces, removedDevices)
      ) {
        continue
      }
      if (!workspace.dirty) {
        delete workspaces[key]
        continue
      }
      workspaces[key] = {
        ...workspace,
        localReason: workspace.localReason ?? localReasonForKey(state, key, removedDevices),
      }
    }
  }

  let active = state.active
  if (active !== null && active.type === 'device') {
    const deviceActive = active
    const deviceGone = !state.devices.some(device => device.deviceId === deviceActive.deviceId)
    if (deviceGone) {
      const fallback = firstProjectKey(state.projects)
      active = fallback === undefined ? null : { type: 'project', key: fallback }
    }
  } else if (active !== null && active.type === 'project') {
    const projectActive = active
    if (
      !projectKeys.has(projectActive.key) &&
      !isActiveHiddenTaskWorkspace(state, projectActive.key, workspaces, removedDevices)
    ) {
      const fallback = firstProjectKey(state.projects)
      active = fallback === undefined ? null : { type: 'project', key: fallback }
    }
  } else if (active !== null && active.type === 'loose') {
    const loose = active
    const deviceGone = !state.devices.some(device => device.deviceId === loose.deviceId)
    const snapshot = state.sessions[loose.deviceId]
    const sessionGone =
      snapshot !== undefined &&
      snapshot.freshness === 'fresh' &&
      !snapshot.sessions.some(session => session.name === loose.session)
    if (deviceGone || sessionGone) {
      const fallback = firstProjectKey(state.projects)
      active = fallback === undefined ? null : { type: 'project', key: fallback }
    }
  }

  return { ...state, workspaces, active }
}

function markSessionsStale(
  sessions: Record<string, DeviceSessionSnapshot>,
  deviceId?: string,
): Record<string, DeviceSessionSnapshot> {
  if (deviceId !== undefined) {
    const snapshot = sessions[deviceId]
    if (snapshot === undefined || snapshot.freshness === 'stale') return sessions
    return { ...sessions, [deviceId]: { ...snapshot, freshness: 'stale' } }
  }
  let changed = false
  const next: Record<string, DeviceSessionSnapshot> = {}
  for (const [id, snapshot] of Object.entries(sessions)) {
    if (snapshot.freshness === 'fresh') {
      changed = true
      next[id] = { ...snapshot, freshness: 'stale' }
    } else {
      next[id] = snapshot
    }
  }
  return changed ? next : sessions
}

function withProjects(state: WorkspaceV2State, projects: Project[]): WorkspaceV2State {
  const visible = projects.filter(project => !isHiddenSystemWorkspacePath(project.path))
  return reconcile(
    { ...state, projects: visible, projectsSync: 'ready', load: null },
    { authoritative: true },
  )
}

function matchesLoad(
  state: WorkspaceV2State,
  connectionGen: number,
  pushSeq?: number,
): boolean {
  if (state.projectsSync !== 'loading' || state.load === null) return false
  if (state.connectionGen !== connectionGen) return false
  if (state.load.connectionGen !== connectionGen) return false
  if (pushSeq !== undefined && (state.pushSeq !== pushSeq || state.load.pushSeq !== pushSeq)) {
    return false
  }
  return true
}

export function workspaceV2Reducer(
  state: WorkspaceV2State,
  action: WorkspaceV2Action,
): WorkspaceV2State {
  switch (action.type) {
    case 'connection-open': {
      if (action.connectionGen < state.connectionGen) return state
      const projectsSync: ProjectsSyncState =
        state.projectsSync === 'unloaded' ? 'unloaded' : 'stale'
      return {
        ...state,
        connectionGen: action.connectionGen,
        projectsSync,
        load: null,
        sessions: markSessionsStale(state.sessions),
      }
    }
    case 'connection-closed':
      return {
        ...state,
        projectsSync:
          state.projectsSync === 'unloaded' || state.projectsSync === 'unsupported'
            ? state.projectsSync
            : 'stale',
        load: null,
        sessions: markSessionsStale(state.sessions),
      }
    case 'projects-load-start':
      if (action.connectionGen !== state.connectionGen) return state
      return {
        ...state,
        projectsSync: 'loading',
        load: { connectionGen: action.connectionGen, pushSeq: state.pushSeq },
      }
    case 'projects-loaded':
      if (!matchesLoad(state, action.connectionGen, action.pushSeq)) return state
      return withProjects(state, action.projects)
    case 'projects-unsupported':
      if (!matchesLoad(state, action.connectionGen, action.pushSeq)) return state
      return {
        ...state,
        projects: [],
        projectsSync: 'unsupported',
        load: null,
      }
    case 'projects-load-failed':
      if (!matchesLoad(state, action.connectionGen)) return state
      return {
        ...state,
        projectsSync: state.projects.length > 0 ? 'stale' : 'unloaded',
        load: null,
      }
    case 'projects-push':
      return withProjects({ ...state, pushSeq: state.pushSeq + 1 }, action.projects)
    case 'project-added': {
      if (action.pushSeq !== state.pushSeq) return state
      if (isHiddenSystemWorkspacePath(action.project.path)) return state
      const key = keyForProject(action.project)
      const exists = state.projects.some(project => keyForProject(project) === key)
      const projects = exists ? state.projects : [...state.projects, action.project]
      const next: WorkspaceV2State = {
        ...state,
        projects,
        projectsSync: state.projectsSync === 'unsupported' ? 'ready' : state.projectsSync,
      }
      return next.projectsSync === 'ready' ? reconcile(next, { authoritative: true }) : next
    }
    case 'project-removed': {
      if (action.pushSeq !== state.pushSeq) return state
      const key = keyForProject({ deviceId: action.deviceId, path: action.path })
      const projects = state.projects.filter(project => keyForProject(project) !== key)
      if (projects.length === state.projects.length) return state
      const next: WorkspaceV2State = { ...state, projects }
      return next.projectsSync === 'ready' ? reconcile(next, { authoritative: true }) : next
    }
    case 'devices': {
      const nextIds = new Set(action.devices.map(device => device.deviceId))
      const removedDevices = new Set(
        state.devices.map(device => device.deviceId).filter(id => !nextIds.has(id)),
      )
      const sessions = { ...state.sessions }
      for (const id of removedDevices) delete sessions[id]
      for (const [id, snapshot] of Object.entries(sessions)) {
        const device = action.devices.find(item => item.deviceId === id)
        if (device !== undefined && device.status !== 'online' && snapshot.freshness === 'fresh') {
          sessions[id] = { ...snapshot, freshness: 'stale' }
        }
      }
      const removedDeviceIds = [
        ...state.removedDeviceIds.filter(id => !nextIds.has(id)),
        ...[...removedDevices].filter(id => !state.removedDeviceIds.includes(id)),
      ]
      const next: WorkspaceV2State = {
        ...state,
        devices: action.devices,
        sessions,
        removedDeviceIds,
        projects: state.projects.filter(project => !removedDevices.has(project.deviceId)),
      }
      if (removedDevices.size === 0) return next
      return reconcile(next, {
        authoritative: state.projectsSync === 'ready',
        removedDevices,
      })
    }
    case 'device-upsert': {
      const exists = state.devices.some(device => device.deviceId === action.device.deviceId)
      const devices = exists
        ? state.devices.map(device =>
            device.deviceId === action.device.deviceId ? action.device : device,
          )
        : [...state.devices, action.device]
      const sessions = { ...state.sessions }
      const snap = sessions[action.device.deviceId]
      if (snap !== undefined && action.device.status !== 'online' && snap.freshness === 'fresh') {
        sessions[action.device.deviceId] = { ...snap, freshness: 'stale' }
      }
      return {
        ...state,
        devices,
        sessions,
        removedDeviceIds: state.removedDeviceIds.filter(id => id !== action.device.deviceId),
      }
    }
    case 'device-engines': {
      let changed = false
      const devices = state.devices.map(device => {
        if (device.deviceId !== action.deviceId) return device
        changed = true
        return { ...device, engines: action.engines }
      })
      return changed ? { ...state, devices } : state
    }
    case 'device-update': {
      if (action.update.status !== 'succeeded') return state
      let changed = false
      const devices = state.devices.map(device => {
        if (device.deviceId !== action.update.target) return device
        changed = true
        return { ...device, version: action.update.to, updateAvailable: undefined }
      })
      return changed ? { ...state, devices } : state
    }
    case 'device-removed': {
      const removedDevices = new Set([action.deviceId])
      const sessions = { ...state.sessions }
      delete sessions[action.deviceId]
      const next: WorkspaceV2State = {
        ...state,
        devices: state.devices.filter(device => device.deviceId !== action.deviceId),
        sessions,
        removedDeviceIds: state.removedDeviceIds.includes(action.deviceId)
          ? state.removedDeviceIds
          : [...state.removedDeviceIds, action.deviceId],
        projects: state.projects.filter(project => project.deviceId !== action.deviceId),
      }
      return reconcile(next, {
        authoritative: state.projectsSync === 'ready',
        removedDevices,
      })
    }
    case 'sessions': {
      // 已删除设备的迟到 listSessions：墓碑优先，其次看设备快照里是否还有它。
      if (state.removedDeviceIds.includes(action.deviceId)) return state
      if (
        state.devices.length > 0 &&
        !state.devices.some(device => device.deviceId === action.deviceId)
      ) {
        return state
      }
      const next: WorkspaceV2State = {
        ...state,
        sessions: {
          ...state.sessions,
          [action.deviceId]: { sessions: action.sessions, freshness: 'fresh' },
        },
      }
      return reconcile(next, { authoritative: false })
    }
    case 'sessions-stale':
      return { ...state, sessions: markSessionsStale(state.sessions, action.deviceId) }
    case 'activate-bot':
      return { ...state, active: { type: 'bot', botId: action.botId } }
    case 'activate-device':
      if (!state.devices.some(device => device.deviceId === action.deviceId)) return state
      return {
        ...state,
        active: {
          type: 'device',
          deviceId: action.deviceId,
          ...(action.focusProjectPath !== undefined
            ? { focusProjectPath: action.focusProjectPath }
            : {}),
        },
      }
    case 'activate-project': {
      const ref = parseProjectKey(action.key)
      if (ref !== undefined && isHiddenSystemWorkspacePath(ref.path)) {
        if (action.allowHiddenTaskChat !== true) return state
        if (!state.devices.some(device => device.deviceId === ref.deviceId)) return state
        return { ...state, active: { type: 'project', key: action.key } }
      }
      const known =
        state.projects.some(project => keyForProject(project) === action.key) ||
        state.workspaces[action.key] !== undefined
      return known ? { ...state, active: { type: 'project', key: action.key } } : state
    }
    case 'activate-loose':
      if (!state.devices.some(device => device.deviceId === action.deviceId)) return state
      return {
        ...state,
        active: { type: 'loose', deviceId: action.deviceId, session: action.session },
      }
    case 'activate-agent-config':
      return { ...state, active: { type: 'agent-config' } }
    case 'activate-network-policy':
      return { ...state, active: { type: 'network-policy' } }

    case 'activate-none':
      return { ...state, active: null }
    case 'workspace-patch': {
      const base = state.workspaces[action.key] ?? createWorkspaceState()
      return {
        ...state,
        workspaces: {
          ...state.workspaces,
          [action.key]: applyWorkspacePatch(base, action.patch),
        },
      }
    }
    case 'workspace-dirty': {
      const base = state.workspaces[action.key] ?? createWorkspaceState()
      const isProject = state.projects.some(project => keyForProject(project) === action.key)
      const localReason =
        action.dirty && !isProject && state.projectsSync === 'ready'
          ? (base.localReason ?? 'removed')
          : base.localReason
      return {
        ...state,
        workspaces: {
          ...state.workspaces,
          [action.key]: { ...base, dirty: action.dirty, localReason },
        },
      }
    }
    case 'workspace-forget': {
      if (state.workspaces[action.key] === undefined) return state
      const workspaces = { ...state.workspaces }
      delete workspaces[action.key]
      const active =
        state.active?.type === 'project' && state.active.key === action.key
          ? (() => {
              const fallback = firstProjectKey(state.projects)
              return fallback === undefined ? null : { type: 'project' as const, key: fallback }
            })()
          : state.active
      return { ...state, workspaces, active }
    }
  }
}
