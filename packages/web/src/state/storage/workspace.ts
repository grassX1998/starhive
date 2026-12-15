import { isHiddenDeviceWorkspacePath } from '@starhive/protocol'

import { parseProjectKey, type ShellIdentity } from '../projects'
import {
  applyWorkspacePatch,
  clampLayout,
  createWorkspaceState,
  toSerializableWorkspace,
  type ActiveSelection,
  type ScopeScene,
  type SerializableWorkspace,
  type WorkspaceFile,
  type WorkspaceLayout,
  type WorkspacePatch,
} from '../workspaceState'
import { isRecord, PersistenceError, readRaw, removeRaw, requireStorage, writeRaw } from './raw'

export const WORKSPACE_KEY_PREFIX = 'starhive.workspace.v2:'
export const ACTIVE_KEY = 'starhive.active.v2'
export const PROJECT_HINTS_KEY = 'starhive.projectHints'
export const MIGRATION_MARKER_KEY = 'starhive.migrate.v1.done'

export function workspaceStorageKey(key: string): string {
  return `${WORKSPACE_KEY_PREFIX}${key}`
}

function parseFiles(value: unknown): WorkspaceFile[] {
  if (!Array.isArray(value)) return []
  const files: WorkspaceFile[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.path !== 'string' || item.path === '') continue
    files.push({ path: item.path })
  }
  return files
}

function parseShells(value: unknown): ShellIdentity[] {
  if (!Array.isArray(value)) return []
  const shells: ShellIdentity[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    if (typeof item.name !== 'string' || item.name === '') continue
    if (typeof item.createdAt !== 'string') continue
    shells.push({ name: item.name, createdAt: item.createdAt })
  }
  return shells
}

function parseShell(value: unknown): ShellIdentity | null {
  if (!isRecord(value)) return null
  if (typeof value.name !== 'string' || value.name === '') return null
  if (typeof value.createdAt !== 'string') return null
  return { name: value.name, createdAt: value.createdAt }
}

const LEGACY_DEFAULT_LAYOUT_SIZES = {
  chatWidth: 520,
  treeWidth: 236,
  shellHeight: 220,
} as const

function parseStoredLayout(value: unknown): WorkspaceLayout {
  if (!isRecord(value)) return clampLayout({})
  const raw = value as Partial<WorkspaceLayout>
  if (raw.customized !== undefined) return clampLayout(raw)
  // 兼容旧版未写 customized 标记的存储：仅把偏离旧默认值的尺寸视为用户手动自定义，
  // 原先未改过的旧默认值自动迁移到新的默认比例。
  const inferred: NonNullable<WorkspaceLayout['customized']> = {}
  const next: Partial<WorkspaceLayout> = {
    ...(typeof raw.chatCollapsed === 'boolean' ? { chatCollapsed: raw.chatCollapsed } : {}),
    ...(typeof raw.treeCollapsed === 'boolean' ? { treeCollapsed: raw.treeCollapsed } : {}),
    ...(typeof raw.shellCollapsed === 'boolean' ? { shellCollapsed: raw.shellCollapsed } : {}),
  }
  if (typeof raw.chatWidth === 'number' && Number.isFinite(raw.chatWidth)) {
    if (Math.round(raw.chatWidth) !== LEGACY_DEFAULT_LAYOUT_SIZES.chatWidth) {
      next.chatWidth = raw.chatWidth
      inferred.chatWidth = true
    }
  }
  if (typeof raw.treeWidth === 'number' && Number.isFinite(raw.treeWidth)) {
    if (Math.round(raw.treeWidth) !== LEGACY_DEFAULT_LAYOUT_SIZES.treeWidth) {
      next.treeWidth = raw.treeWidth
      inferred.treeWidth = true
    }
  }
  if (typeof raw.shellHeight === 'number' && Number.isFinite(raw.shellHeight)) {
    if (Math.round(raw.shellHeight) !== LEGACY_DEFAULT_LAYOUT_SIZES.shellHeight) {
      next.shellHeight = raw.shellHeight
      inferred.shellHeight = true
    }
  }
  if (Object.keys(inferred).length > 0) next.customized = inferred
  return clampLayout(next)
}

function parseScopeScenes(value: unknown): Record<string, ScopeScene> | undefined {
  if (!isRecord(value)) return undefined
  const scenes: Record<string, ScopeScene> = {}
  for (const [rootPath, rawScene] of Object.entries(value)) {
    if (rootPath === '' || !isRecord(rawScene)) continue
    scenes[rootPath] = {
      openFiles: parseFiles(rawScene.openFiles),
      activeFile: typeof rawScene.activeFile === 'string' ? rawScene.activeFile : null,
      treeView:
        rawScene.treeView === 'changes'
          ? 'changes'
          : rawScene.treeView === 'agent'
            ? 'agent'
            : 'files',
      hiddenShells: parseShells(rawScene.hiddenShells),
      activeShell: parseShell(rawScene.activeShell),
    }
  }
  return Object.keys(scenes).length > 0 ? scenes : undefined
}

/** 字段级校验：坏字段回落默认值，其它合法字段照常保留。 */
function parseWorkspace(value: unknown): SerializableWorkspace | undefined {
  if (!isRecord(value)) return undefined
  const scopeScenes = parseScopeScenes(value.scopeScenes)
  return {
    openFiles: parseFiles(value.openFiles),
    activeFile: typeof value.activeFile === 'string' ? value.activeFile : null,
    treeView:
      value.treeView === 'changes'
        ? 'changes'
        : value.treeView === 'agent'
          ? 'agent'
          : 'files',
    layout: parseStoredLayout(value.layout),
    hiddenShells: parseShells(value.hiddenShells),
    activeShell: parseShell(value.activeShell),
    activeChatId: typeof value.activeChatId === 'string' ? value.activeChatId : null,
    ...(scopeScenes === undefined ? {} : { scopeScenes }),
  }
}

export function readWorkspace(key: string): SerializableWorkspace | undefined {
  const raw = readRaw('local', workspaceStorageKey(key))
  if (raw === null) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  return parseWorkspace(parsed)
}

/** 读出本浏览器保存的全部项目现场；坏条目逐项跳过。 */
export function readWorkspaces(): Record<string, SerializableWorkspace> {
  const store = requireStorage('local')
  const names: string[] = []
  try {
    for (let index = 0; index < store.length; index += 1) {
      const name = store.key(index)
      if (name !== null && name.startsWith(WORKSPACE_KEY_PREFIX)) names.push(name)
    }
  } catch (error) {
    throw new PersistenceError('read', WORKSPACE_KEY_PREFIX, error)
  }
  const workspaces: Record<string, SerializableWorkspace> = {}
  for (const name of names) {
    const key = name.slice(WORKSPACE_KEY_PREFIX.length)
    const workspace = readWorkspace(key)
    if (workspace !== undefined) workspaces[key] = workspace
  }
  return workspaces
}

export function writeWorkspace(key: string, workspace: SerializableWorkspace): void {
  const normalized = parseWorkspace(workspace) ?? parseWorkspace({})
  if (normalized === undefined) return
  writeRaw('local', workspaceStorageKey(key), JSON.stringify(normalized))
}

/** 字段级写入：先读最新值再合并，减少多窗口互相覆盖。 */
export function patchWorkspace(key: string, patch: WorkspacePatch): SerializableWorkspace {
  const current = readWorkspace(key)
  const state = applyWorkspacePatch(
    current === undefined ? createWorkspaceState() : { ...current, dirty: false },
    patch,
  )
  const next = toSerializableWorkspace(state)
  writeWorkspace(key, next)
  return next
}

export function removeWorkspace(key: string): void {
  removeRaw('local', workspaceStorageKey(key))
}

function parseActive(value: unknown): ActiveSelection {
  if (!isRecord(value)) return null
  if (value.type === 'bot' && typeof value.botId === 'string' && value.botId !== '') {
    return { type: 'bot', botId: value.botId }
  }
  if (value.type === 'device' && typeof value.deviceId === 'string' && value.deviceId !== '') {
    return {
      type: 'device',
      deviceId: value.deviceId,
      ...(typeof value.focusProjectPath === 'string' && value.focusProjectPath !== ''
        ? { focusProjectPath: value.focusProjectPath }
        : {}),
    }
  }
  if (value.type === 'project' && typeof value.key === 'string' && value.key !== '') {
    const parsed = parseProjectKey(value.key)
    if (parsed !== undefined && isHiddenDeviceWorkspacePath(parsed.path)) return null
    return { type: 'project', key: value.key }
  }
  if (value.type === 'agent-config') return { type: 'agent-config' }
  if (value.type === 'network-policy') return { type: 'network-policy' }
  if (
    value.type === 'loose' &&
    typeof value.deviceId === 'string' &&
    value.deviceId !== '' &&
    typeof value.session === 'string' &&
    value.session !== ''
  ) {
    return { type: 'loose', deviceId: value.deviceId, session: value.session }
  }
  return null
}

/** 本窗口当前选中项；坏数据静默回落到 `null`。 */
export function readActive(): ActiveSelection {
  const raw = readRaw('session', ACTIVE_KEY)
  if (raw === null) return null
  try {
    return parseActive(JSON.parse(raw))
  } catch {
    return null
  }
}

export function writeActive(active: ActiveSelection): void {
  writeRaw('session', ACTIVE_KEY, JSON.stringify(active))
}

/** 忽略的项目建议键：`deviceId\0path`。 */
export function projectHintKey(deviceId: string, path: string): string {
  return `${deviceId}\u0000${path}`
}

export function readProjectHints(): string[] {
  const raw = readRaw('local', PROJECT_HINTS_KEY)
  if (raw === null) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const hints: string[] = []
  for (const item of parsed) {
    if (typeof item !== 'string' || item === '') continue
    if (!hints.includes(item)) hints.push(item)
  }
  return hints
}

export function writeProjectHints(hints: readonly string[]): void {
  writeRaw('local', PROJECT_HINTS_KEY, JSON.stringify([...new Set(hints)]))
}

/** 迁移完成标记只写本窗口（sessionStorage）；生效后不再读取旧键。 */
export function readMigrationMarker(): boolean {
  return readRaw('session', MIGRATION_MARKER_KEY) === '1'
}

export function writeMigrationMarker(): void {
  writeRaw('session', MIGRATION_MARKER_KEY, '1')
}

export const PROJECT_OPEN_KEY = 'starhive.v2.projectOpen'

export function readProjectOpen(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(PROJECT_OPEN_KEY)
    if (raw === null) return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const result: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'boolean') result[key] = value
    }
    return result
  } catch {
    return {}
  }
}

export function writeProjectOpen(value: Record<string, boolean>): void {
  try {
    localStorage.setItem(PROJECT_OPEN_KEY, JSON.stringify(value))
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}
