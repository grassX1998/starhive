import type {
  DeviceSummary,
  EngineStatusMap,
  Project,
  SessionInfo,
  UpdateRecord,
} from '@starhive/protocol'

import { normalizeProjectPath, projectKey, type ShellIdentity } from '../projects'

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

export type ActiveSelection =
  | { type: 'bot'; botId: string }
  | { type: 'device'; deviceId: string; focusProjectPath?: string }
  | { type: 'project'; key: string }
  | { type: 'loose'; deviceId: string; session: string }
  /** 独立的「Agent 配置」视图；刷新后恢复。 */
  | { type: 'agent-config' }
  /** 独立的「网络策略」视图；刷新后恢复。 */
  | { type: 'network-policy' }
  /** 独立的「复盘与进化」静默视图；刷新后恢复。 */
  | { type: 'session-review' }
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
  | { type: 'activate-bot'; botId: string }
  | { type: 'activate-device'; deviceId: string; focusProjectPath?: string }
  | { type: 'activate-project'; key: string }
  | { type: 'activate-loose'; deviceId: string; session: string }
  | { type: 'activate-agent-config' }
  | { type: 'activate-network-policy' }
  | { type: 'activate-session-review' }
  | { type: 'activate-none' }
  | { type: 'workspace-patch'; key: string; patch: WorkspacePatch }
  | { type: 'workspace-dirty'; key: string; dirty: boolean }
  | { type: 'workspace-forget'; key: string }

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

/** 项目键的唯一入口：hub 路径已规范，这里再兜一次底。 */
export function keyForProject(project: Pick<Project, 'deviceId' | 'path'>): string {
  const normalized = normalizeProjectPath(project.path)
  const path = normalized.status === 'ok' ? normalized.path : project.path
  return projectKey(project.deviceId, path)
}

export function projectKeysOf(projects: readonly Project[]): Set<string> {
  const keys = new Set<string>()
  for (const project of projects) keys.add(keyForProject(project))
  return keys
}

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
