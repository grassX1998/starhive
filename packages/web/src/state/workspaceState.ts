import type {
  DeviceSummary,
  EngineStatusMap,
  Project,
  SessionInfo,
  UpdateRecord,
} from '@starhive/protocol'

import {
  groupSessions,
  normalizeProjectPath,
  parseProjectKey,
  projectKey,
  type ProjectSessionGroup,
  type ProjectSuggestion,
  type SessionGroups,
  type ShellIdentity,
} from './projects'

/**
 * v2 项目工作区的状态模型（DESIGN.md §8.7 / §8.11 / §8.12）。
 *
 * 事实分层：hub 的项目列表决定「有哪些项目」；本窗口决定「在看什么」；设备 tmux
 * 决定「哪些会话还活着」。项目归属始终由 `groupSessions` 派生，不做缓存，所以项目
 * 移除后剩余项目（包括父项目）会自然接管其会话。
 *
 * 本模块不接入界面；所有函数是纯函数，持久化与网络由调用方负责。`dirty` 由调用方
 * 通过 action 告知，reducer 不持有草稿正文。
 */

/** 项目列表同步状态；`unsupported` 表示 hub 没有 /api/projects（不是空列表）。 */
export type ProjectsSyncState = 'unloaded' | 'loading' | 'ready' | 'unsupported' | 'stale'

/** 本地游离工作区的保留原因。 */
export type LocalWorkspaceReason = 'removed' | 'device-offline' | 'device-deleted'

export type TreeView = 'files' | 'changes' | 'agent'

/** 打开的文件描述符。首版只需要路径，后续可在此扩展 diff 等字段。 */
export interface WorkspaceFile {
  path: string
}

export interface WorkspaceLayoutCustomFlags {
  chatWidth?: boolean
  treeWidth?: boolean
  shellHeight?: boolean
}

export interface WorkspaceLayout {
  chatWidth: number
  chatCollapsed: boolean
  treeWidth: number
  treeCollapsed: boolean
  shellHeight: number
  shellCollapsed: boolean
  /** 记录哪些尺寸被用户手动拖动过；未自定义的维度随工作区尺寸按默认比例自适应。 */
  customized?: WorkspaceLayoutCustomFlags
}

/** 单个工作区根路径（项目主目录或某个 Task Worktree）下的文件/SCM/终端现场。 */
export interface ScopeScene {
  openFiles: WorkspaceFile[]
  activeFile: string | null
  treeView: TreeView
  hiddenShells: ShellIdentity[]
  activeShell: ShellIdentity | null
}

export const EMPTY_SCOPE_SCENE: ScopeScene = {
  openFiles: [],
  activeFile: null,
  treeView: 'files',
  hiddenShells: [],
  activeShell: null,
}

/** 可持久化的现场字段；不存正文、冲突、channel 或临时响应式折叠。 */
export interface SerializableWorkspace {
  openFiles: WorkspaceFile[]
  activeFile: string | null
  treeView: TreeView
  layout: WorkspaceLayout
  hiddenShells: ShellIdentity[]
  activeShell: ShellIdentity | null
  activeChatId: string | null
  /** 按 worktree 根路径隔离的右侧编辑器 + SCM + 终端现场。 */
  scopeScenes?: Record<string, ScopeScene>
}

export interface WorkspaceState extends SerializableWorkspace {
  /** 是否存在未保存文本；由调用方通过 `workspace-dirty` 告知。 */
  dirty: boolean
  /** 仅当项目已不在 hub 列表时存在；表示这是本窗口保留的游离工作区。 */
  localReason?: LocalWorkspaceReason
}

/** 字段级更新；未出现的字段保持不变。 */
export interface WorkspacePatch {
  openFiles?: WorkspaceFile[]
  activeFile?: string | null
  treeView?: TreeView
  layout?: Partial<WorkspaceLayout>
  hiddenShells?: ShellIdentity[]
  activeShell?: ShellIdentity | null
  activeChatId?: string | null
  scopeScenes?: Record<string, ScopeScene>
}

/** 工作区默认面板占比（相对主工作区宽/高）：对话 25%、中间栏 16%、编辑器自适应 ~57%、底部终端 16.5%。 */
export const WORKSPACE_DEFAULT_RATIOS = {
  chatWidth: 0.25,
  treeWidth: 0.16,
  shellHeight: 0.165,
} as const

export const DEFAULT_WORKSPACE_LAYOUT: WorkspaceLayout = {
  chatWidth: 565,
  chatCollapsed: false,
  treeWidth: 360,
  treeCollapsed: false,
  shellHeight: 220,
  shellCollapsed: false,
}

export const WORKSPACE_LIMITS = {
  chatWidth: { min: 300, max: 820 },
  treeWidth: { min: 180, max: 360 },
  shellHeight: { min: 120, max: 2000 },
} as const

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

function sanitizeCustomFlags(
  flags: WorkspaceLayoutCustomFlags | undefined,
): WorkspaceLayoutCustomFlags | undefined {
  if (flags === undefined || typeof flags !== 'object' || flags === null) return undefined
  const clean: WorkspaceLayoutCustomFlags = {}
  if (flags.chatWidth === true) clean.chatWidth = true
  if (flags.treeWidth === true) clean.treeWidth = true
  if (flags.shellHeight === true) clean.shellHeight = true
  return Object.keys(clean).length > 0 ? clean : undefined
}

/** 按工作区容器尺寸换算默认面板宽高；容器未测量（≤0）时回退基准默认值。 */
export function defaultLayoutForSize(
  mainWidth: number,
  mainHeight: number,
): Pick<WorkspaceLayout, 'chatWidth' | 'treeWidth' | 'shellHeight'> {
  return {
    chatWidth:
      mainWidth > 0
        ? clampNumber(
            mainWidth * WORKSPACE_DEFAULT_RATIOS.chatWidth,
            WORKSPACE_LIMITS.chatWidth.min,
            WORKSPACE_LIMITS.chatWidth.max,
            DEFAULT_WORKSPACE_LAYOUT.chatWidth,
          )
        : DEFAULT_WORKSPACE_LAYOUT.chatWidth,
    treeWidth:
      mainWidth > 0
        ? clampNumber(
            mainWidth * WORKSPACE_DEFAULT_RATIOS.treeWidth,
            WORKSPACE_LIMITS.treeWidth.min,
            WORKSPACE_LIMITS.treeWidth.max,
            DEFAULT_WORKSPACE_LAYOUT.treeWidth,
          )
        : DEFAULT_WORKSPACE_LAYOUT.treeWidth,
    shellHeight:
      mainHeight > 0
        ? clampNumber(
            mainHeight * WORKSPACE_DEFAULT_RATIOS.shellHeight,
            WORKSPACE_LIMITS.shellHeight.min,
            WORKSPACE_LIMITS.shellHeight.max,
            DEFAULT_WORKSPACE_LAYOUT.shellHeight,
          )
        : DEFAULT_WORKSPACE_LAYOUT.shellHeight,
  }
}

/** 解析当前应渲染的面板宽高：用户手动拖动过的维度保持固定值，其余按默认比例自适应。 */
export function resolveWorkspaceLayout(
  layout: WorkspaceLayout,
  mainWidth: number,
  mainHeight: number,
): { chatWidth: number; treeWidth: number; shellHeight: number; maxChatWidth: number } {
  const defaults = defaultLayoutForSize(mainWidth, mainHeight)
  const maxChatWidth =
    mainWidth > 0
      ? Math.max(
          WORKSPACE_LIMITS.chatWidth.min,
          Math.min(WORKSPACE_LIMITS.chatWidth.max, mainWidth - 260),
        )
      : WORKSPACE_LIMITS.chatWidth.max
  const rawChatWidth = layout.customized?.chatWidth === true ? layout.chatWidth : defaults.chatWidth
  const treeWidth = layout.customized?.treeWidth === true ? layout.treeWidth : defaults.treeWidth
  const shellHeight =
    layout.customized?.shellHeight === true ? layout.shellHeight : defaults.shellHeight
  return {
    chatWidth: Math.min(rawChatWidth, maxChatWidth),
    treeWidth,
    shellHeight,
    maxChatWidth,
  }
}

/** 把布局值收敛到可用范围；坏值逐项回落到默认值。 */
export function clampLayout(layout: Partial<WorkspaceLayout>): WorkspaceLayout {
  const customized = sanitizeCustomFlags(layout.customized)
  return {
    chatWidth: clampNumber(
      layout.chatWidth,
      WORKSPACE_LIMITS.chatWidth.min,
      WORKSPACE_LIMITS.chatWidth.max,
      DEFAULT_WORKSPACE_LAYOUT.chatWidth,
    ),
    chatCollapsed:
      typeof layout.chatCollapsed === 'boolean'
        ? layout.chatCollapsed
        : DEFAULT_WORKSPACE_LAYOUT.chatCollapsed,
    treeWidth: clampNumber(
      layout.treeWidth,
      WORKSPACE_LIMITS.treeWidth.min,
      WORKSPACE_LIMITS.treeWidth.max,
      DEFAULT_WORKSPACE_LAYOUT.treeWidth,
    ),
    treeCollapsed:
      typeof layout.treeCollapsed === 'boolean'
        ? layout.treeCollapsed
        : DEFAULT_WORKSPACE_LAYOUT.treeCollapsed,
    shellHeight: clampNumber(
      layout.shellHeight,
      WORKSPACE_LIMITS.shellHeight.min,
      WORKSPACE_LIMITS.shellHeight.max,
      DEFAULT_WORKSPACE_LAYOUT.shellHeight,
    ),
    shellCollapsed:
      typeof layout.shellCollapsed === 'boolean'
        ? layout.shellCollapsed
        : DEFAULT_WORKSPACE_LAYOUT.shellCollapsed,
    ...(customized === undefined ? {} : { customized }),
  }
}

function sanitizeFiles(files: readonly WorkspaceFile[]): WorkspaceFile[] {
  const result: WorkspaceFile[] = []
  for (const file of files) {
    if (typeof file?.path !== 'string' || file.path === '') continue
    result.push({ path: file.path })
  }
  return result
}

function sanitizeShells(shells: readonly ShellIdentity[]): ShellIdentity[] {
  const result: ShellIdentity[] = []
  for (const shell of shells) {
    if (typeof shell?.name !== 'string' || shell.name === '') continue
    if (typeof shell.createdAt !== 'string') continue
    result.push({ name: shell.name, createdAt: shell.createdAt })
  }
  return result
}

function sanitizeScopeScene(scene: Partial<ScopeScene>): ScopeScene {
  const activeShell =
    scene.activeShell == null ? null : (sanitizeShells([scene.activeShell])[0] ?? null)
  return {
    openFiles: sanitizeFiles(Array.isArray(scene.openFiles) ? scene.openFiles : []),
    activeFile: typeof scene.activeFile === 'string' ? scene.activeFile : null,
    treeView:
      scene.treeView === 'changes' || scene.treeView === 'agent' ? scene.treeView : 'files',
    hiddenShells: sanitizeShells(Array.isArray(scene.hiddenShells) ? scene.hiddenShells : []),
    activeShell,
  }
}

function sanitizeScopeScenes(
  scenes: Record<string, ScopeScene> | undefined,
): Record<string, ScopeScene> | undefined {
  if (scenes === undefined) return undefined
  const next: Record<string, ScopeScene> = {}
  for (const [rootPath, scene] of Object.entries(scenes)) {
    if (rootPath === '' || typeof scene !== 'object' || scene === null) continue
    next[rootPath] = sanitizeScopeScene(scene)
  }
  return Object.keys(next).length > 0 ? next : undefined
}

export function readWorkspaceScope(
  workspace: Pick<
    WorkspaceState,
    'openFiles' | 'activeFile' | 'treeView' | 'hiddenShells' | 'activeShell' | 'scopeScenes'
  >,
  effectiveRoot: string,
  primaryPath: string,
): ScopeScene {
  if (effectiveRoot === primaryPath) {
    return {
      openFiles: workspace.openFiles,
      activeFile: workspace.activeFile,
      treeView: workspace.treeView,
      hiddenShells: workspace.hiddenShells,
      activeShell: workspace.activeShell,
    }
  }
  return workspace.scopeScenes?.[effectiveRoot] ?? EMPTY_SCOPE_SCENE
}

export function buildWorkspaceScopePatch(
  workspace: Pick<
    WorkspaceState,
    'openFiles' | 'activeFile' | 'treeView' | 'hiddenShells' | 'activeShell' | 'scopeScenes'
  >,
  effectiveRoot: string,
  primaryPath: string,
  partial: Partial<ScopeScene>,
): WorkspacePatch {
  if (effectiveRoot === primaryPath) {
    return { ...partial }
  }
  const current = readWorkspaceScope(workspace, effectiveRoot, primaryPath)
  const merged = sanitizeScopeScene({ ...current, ...partial })
  return {
    scopeScenes: {
      ...(workspace.scopeScenes ?? {}),
      [effectiveRoot]: merged,
    },
  }
}

export function applyWorkspacePatch(base: WorkspaceState, patch: WorkspacePatch): WorkspaceState {
  const next: WorkspaceState = {
    ...base,
    openFiles: [...base.openFiles],
    layout: { ...base.layout },
    hiddenShells: [...base.hiddenShells],
  }
  if (patch.openFiles !== undefined) next.openFiles = sanitizeFiles(patch.openFiles)
  if (patch.activeFile !== undefined) next.activeFile = patch.activeFile
  if (patch.treeView === 'files' || patch.treeView === 'changes' || patch.treeView === 'agent') {
    next.treeView = patch.treeView
  }
  if (patch.layout !== undefined) {
    const mergedCustomized: WorkspaceLayoutCustomFlags = {
      ...(base.layout.customized ?? {}),
      ...(patch.layout.customized ?? {}),
    }
    if (typeof patch.layout.chatWidth === 'number' && Number.isFinite(patch.layout.chatWidth)) {
      mergedCustomized.chatWidth = true
    }
    if (typeof patch.layout.treeWidth === 'number' && Number.isFinite(patch.layout.treeWidth)) {
      mergedCustomized.treeWidth = true
    }
    if (typeof patch.layout.shellHeight === 'number' && Number.isFinite(patch.layout.shellHeight)) {
      mergedCustomized.shellHeight = true
    }
    next.layout = clampLayout({
      ...base.layout,
      ...patch.layout,
      customized: mergedCustomized,
    })
  }
  if (patch.hiddenShells !== undefined) next.hiddenShells = sanitizeShells(patch.hiddenShells)
  if (patch.activeShell !== undefined) {
    next.activeShell =
      patch.activeShell === null
        ? null
        : (sanitizeShells([patch.activeShell])[0] ?? base.activeShell)
  }
  if (patch.activeChatId !== undefined) next.activeChatId = patch.activeChatId
  if (patch.scopeScenes !== undefined) {
    const sanitized = sanitizeScopeScenes({
      ...(base.scopeScenes ?? {}),
      ...patch.scopeScenes,
    })
    if (sanitized === undefined) delete next.scopeScenes
    else next.scopeScenes = sanitized
  }
  return next
}

/** 新建一个默认现场；迁移与 reducer 共用。 */
export function createWorkspaceState(patch: WorkspacePatch = {}): WorkspaceState {
  return applyWorkspacePatch(
    {
      openFiles: [],
      activeFile: null,
      treeView: 'files',
      layout: clampLayout(DEFAULT_WORKSPACE_LAYOUT),
      hiddenShells: [],
      activeShell: null,
      activeChatId: null,
      dirty: false,
    },
    patch,
  )
}

/** 去掉运行期字段，得到可写入 localStorage 的形状。 */
export function toSerializableWorkspace(workspace: WorkspaceState): SerializableWorkspace {
  const scopeScenes = sanitizeScopeScenes(workspace.scopeScenes)
  return {
    openFiles: workspace.openFiles.map(file => ({ path: file.path })),
    activeFile: workspace.activeFile,
    treeView: workspace.treeView,
    layout: clampLayout(workspace.layout),
    hiddenShells: workspace.hiddenShells.map(shell => ({
      name: shell.name,
      createdAt: shell.createdAt,
    })),
    activeShell:
      workspace.activeShell === null
        ? null
        : { name: workspace.activeShell.name, createdAt: workspace.activeShell.createdAt },
    activeChatId: workspace.activeChatId,
    ...(scopeScenes === undefined ? {} : { scopeScenes }),
  }
}

export type ActiveSelection =
  | { type: 'project'; key: string }
  | { type: 'loose'; deviceId: string; session: string }
  /** 独立的「Agent 配置」视图；刷新后恢复。 */
  | { type: 'agent-config' }
  /** 独立的「网络策略」视图；刷新后恢复。 */
  | { type: 'network-policy' }
  | null

export interface DeviceSessionSnapshot {
  sessions: SessionInfo[]
  freshness: 'fresh' | 'stale'
}

export type SessionsFreshness = 'unloaded' | 'fresh' | 'stale'

export interface WorkspaceV2State {
  /** 与 UiConnection 的连接代次对齐；reducer 用它丢弃旧连接的回包。 */
  connectionGen: number
  /** 项目列表推送序号；每次推送 +1，用于丢弃被推送超越的 GET 回包。 */
  pushSeq: number
  projects: Project[]
  projectsSync: ProjectsSyncState
  /** 正在等待的 GET；`null` 表示没有在途请求。 */
  load: { connectionGen: number; pushSeq: number } | null
  active: ActiveSelection
  workspaces: Record<string, WorkspaceState>
  devices: DeviceSummary[]
  sessions: Record<string, DeviceSessionSnapshot>
  /** 已删除设备的墓碑；用于拒收迟到 listSessions，设备重新出现时清除。 */
  removedDeviceIds: string[]
}

export const initialWorkspaceV2State: WorkspaceV2State = {
  connectionGen: 0,
  pushSeq: 0,
  projects: [],
  projectsSync: 'unloaded',
  load: null,
  active: null,
  workspaces: {},
  devices: [],
  sessions: {},
  removedDeviceIds: [],
}

export type WorkspaceV2Action =
  | { type: 'connection-open'; connectionGen: number }
  | { type: 'connection-closed' }
  | { type: 'projects-load-start'; connectionGen: number }
  | {
      type: 'projects-loaded'
      connectionGen: number
      pushSeq: number
      projects: Project[]
    }
  | { type: 'projects-unsupported'; connectionGen: number; pushSeq: number }
  | { type: 'projects-load-failed'; connectionGen: number }
  | { type: 'projects-push'; projects: Project[] }
  /** POST /api/projects 的回包；若期间有更新的推送则忽略。 */
  | { type: 'project-added'; project: Project; pushSeq: number }
  /** DELETE /api/projects 的回包；若期间有更新的推送则忽略。 */
  | { type: 'project-removed'; deviceId: string; path: string; pushSeq: number }
  | { type: 'devices'; devices: DeviceSummary[] }
  | { type: 'device-upsert'; device: DeviceSummary }
  | { type: 'device-engines'; deviceId: string; engines: EngineStatusMap }
  | { type: 'device-update'; update: UpdateRecord }
  | { type: 'device-removed'; deviceId: string }
  | { type: 'sessions'; deviceId: string; sessions: SessionInfo[] }
  | { type: 'sessions-stale'; deviceId?: string }
  | { type: 'activate-project'; key: string }
  | { type: 'activate-loose'; deviceId: string; session: string }
  | { type: 'activate-agent-config' }
  | { type: 'activate-network-policy' }
  | { type: 'activate-none' }
  | { type: 'workspace-patch'; key: string; patch: WorkspacePatch }
  | { type: 'workspace-dirty'; key: string; dirty: boolean }
  | { type: 'workspace-forget'; key: string }

/** 项目键的唯一入口：hub 路径已规范，这里再兜一次底。 */
export function keyForProject(project: Pick<Project, 'deviceId' | 'path'>): string {
  const normalized = normalizeProjectPath(project.path)
  const path = normalized.status === 'ok' ? normalized.path : project.path
  return projectKey(project.deviceId, path)
}

function projectKeysOf(projects: readonly Project[]): Set<string> {
  const keys = new Set<string>()
  for (const project of projects) keys.add(keyForProject(project))
  return keys
}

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
  if (active !== null && active.type === 'project') {
    const projectActive = active
    if (!projectKeys.has(projectActive.key)) {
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
  return reconcile(
    { ...state, projects, projectsSync: 'ready', load: null },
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
    case 'activate-project': {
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

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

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
