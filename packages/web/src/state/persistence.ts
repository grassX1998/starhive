import type { ChatEngine, SessionKind } from '@starhive/protocol'

import type { Tab } from './appState'
import type { ShellIdentity } from './projects'
import {
  applyWorkspacePatch,
  clampLayout,
  createWorkspaceState,
  toSerializableWorkspace,
  type ActiveSelection,
  type SerializableWorkspace,
  type WorkspaceFile,
  type WorkspaceLayout,
  type WorkspacePatch,
} from './workspaceState'

const CWD_PREFIX = 'starhive.cwd.'
const TABS_KEY = 'starhive.tabs'
const ACK_KEY = 'starhive.updateAck'
const DOCK_KEY = 'starhive.editorDock'
const SCHEME_KEY = 'starhive.appearance'
const AGENT_SECTION_KEY = 'starhive.agentConfigSection'

/** v1 遗留键：迁移后仍只读保留，不删除（§8.12 阻断项 2）。 */
export const V1_TABS_KEY = TABS_KEY
export const V1_DOCK_KEY = DOCK_KEY

export const WORKSPACE_KEY_PREFIX = 'starhive.workspace.v2:'
export const ACTIVE_KEY = 'starhive.active.v2'
export const PROJECT_HINTS_KEY = 'starhive.projectHints'
export const MIGRATION_MARKER_KEY = 'starhive.migrate.v1.done'
export const CHAT_DRAFTS_KEY = 'starhive.chat.drafts'

const MAX_CHAT_DRAFTS = 50
const MAX_CHAT_DRAFT_CHARS = 65_536

/** 用户选择的外观偏好；`system` 跟随操作系统。 */
export type SchemePref = 'light' | 'dark' | 'system'

/** 实际生效的外观；整屏只有浅色与深色两档。 */
export type ResolvedScheme = 'light' | 'dark'

export const SCHEME_PREFS: readonly SchemePref[] = ['light', 'dark', 'system']

export const DOCK_MIN_WIDTH = 300
export const DOCK_MAX_WIDTH = 560
export const DOCK_DEFAULT_WIDTH = 380

function storage(kind: 'local' | 'session'): Storage | undefined {
  try {
    return kind === 'local' ? window.localStorage : window.sessionStorage
  } catch {
    return undefined
  }
}

/**
 * v2 现场持久化的存储异常（配额满、隐私模式禁用存储等）。
 * 旧键的读写保持静默降级；v2 现场要向上报告，避免用户以为已保存。
 */
export class PersistenceError extends Error {
  readonly operation: 'access' | 'read' | 'write' | 'remove'
  readonly key: string
  readonly reason: unknown

  constructor(operation: PersistenceError['operation'], key: string, reason: unknown) {
    super(`storage ${operation} failed${key === '' ? '' : `: ${key}`}`)
    this.name = 'PersistenceError'
    this.operation = operation
    this.key = key
    this.reason = reason
  }
}

function requireStorage(kind: 'local' | 'session'): Storage {
  try {
    return kind === 'local' ? window.localStorage : window.sessionStorage
  } catch (error) {
    throw new PersistenceError('access', '', error)
  }
}

function readRaw(kind: 'local' | 'session', key: string): string | null {
  try {
    return requireStorage(kind).getItem(key)
  } catch (error) {
    if (error instanceof PersistenceError) throw error
    throw new PersistenceError('read', key, error)
  }
}

function writeRaw(kind: 'local' | 'session', key: string, value: string): void {
  try {
    requireStorage(kind).setItem(key, value)
  } catch (error) {
    if (error instanceof PersistenceError) throw error
    throw new PersistenceError('write', key, error)
  }
}

function removeRaw(kind: 'local' | 'session', key: string): void {
  try {
    requireStorage(kind).removeItem(key)
  } catch (error) {
    if (error instanceof PersistenceError) throw error
    throw new PersistenceError('remove', key, error)
  }
}

export function readCwd(deviceId: string): string | undefined {
  const value = storage('local')?.getItem(`${CWD_PREFIX}${deviceId}`)
  return value === null || value === undefined || value === '' ? undefined : value
}

export function writeCwd(deviceId: string, cwd: string): void {
  try {
    storage('local')?.setItem(`${CWD_PREFIX}${deviceId}`, cwd)
  } catch {
    // 存储不可用时只丢失记忆，不影响主流程。
  }
}

export type PersistedTab =
  | {
      type: 'terminal'
      deviceId: string
      session: string
      kind: SessionKind
      cwd: string
      displayName: string
    }
  | { type: 'editor'; deviceId: string; rootPath: string; label: string }
  | {
      type: 'chat'
      deviceId: string
      chatId: string
      engine: ChatEngine
      cwd: string
      label: string
    }

const SESSION_KINDS: readonly SessionKind[] = ['shell', 'codex', 'claude', 'opencode', 'agy']
const CHAT_ENGINES: readonly ChatEngine[] = ['claude', 'codex', 'opencode', 'agy']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * 读取标签。
 * 旧版本（无 `type`）只存终端会话：自动迁为 `type:'terminal'`，不丢用户现场。
 * 非法条目直接过滤，避免一条坏数据让整个恢复失败。
 */
export function readTabs(): PersistedTab[] {
  const raw = storage('session')?.getItem(TABS_KEY)
  if (raw === null || raw === undefined) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const result: PersistedTab[] = []
    for (const item of parsed) {
      if (!isRecord(item)) continue
      if (item.type === 'editor') {
        if (
          typeof item.deviceId === 'string' &&
          typeof item.rootPath === 'string' &&
          typeof item.label === 'string'
        ) {
          result.push({
            type: 'editor',
            deviceId: item.deviceId,
            rootPath: item.rootPath,
            label: item.label,
          })
        }
        continue
      }
      if (item.type === 'chat') {
        if (
          typeof item.deviceId === 'string' &&
          typeof item.chatId === 'string' &&
          typeof item.engine === 'string' &&
          CHAT_ENGINES.includes(item.engine as ChatEngine) &&
          typeof item.cwd === 'string' &&
          typeof item.label === 'string'
        ) {
          result.push({
            type: 'chat',
            deviceId: item.deviceId,
            chatId: item.chatId,
            engine: item.engine as ChatEngine,
            cwd: item.cwd,
            label: item.label,
          })
        }
        continue
      }
      // 旧条目没有 type；带合法会话字段就按终端标签迁移。
      if (
        (item.type === undefined || item.type === 'terminal') &&
        typeof item.deviceId === 'string' &&
        typeof item.session === 'string' &&
        typeof item.kind === 'string' &&
        SESSION_KINDS.includes(item.kind as SessionKind) &&
        typeof item.cwd === 'string' &&
        typeof item.displayName === 'string'
      ) {
        result.push({
          type: 'terminal',
          deviceId: item.deviceId,
          session: item.session,
          kind: item.kind as SessionKind,
          cwd: item.cwd,
          displayName: item.displayName,
        })
      }
    }
    return result
  } catch {
    return []
  }
}

export function writeTabs(tabs: Tab[]): void {
  try {
    const persisted: PersistedTab[] = tabs.flatMap((tab): PersistedTab[] => {
      if (tab.type === 'terminal') {
        return [
          {
            type: 'terminal',
            deviceId: tab.deviceId,
            session: tab.session,
            kind: tab.kind,
            cwd: tab.cwd,
            displayName: tab.displayName,
          },
        ]
      }
      if (tab.type === 'editor') {
        return [{ type: 'editor', deviceId: tab.deviceId, rootPath: tab.rootPath, label: tab.label }]
      }
      return [
        {
          type: 'chat',
          deviceId: tab.deviceId,
          chatId: tab.chatId,
          engine: tab.engine,
          cwd: tab.cwd,
          label: tab.label,
        },
      ]
    })
    storage('session')?.setItem(TABS_KEY, JSON.stringify(persisted))
  } catch {
    // 忽略存储失败。
  }
}

export function clearTabs(): void {
  try {
    storage('session')?.removeItem(TABS_KEY)
  } catch {
    // 忽略。
  }
}

export interface DockPrefs {
  open: boolean
  width: number
}

export function clampDockWidth(width: number): number {
  if (!Number.isFinite(width)) return DOCK_DEFAULT_WIDTH
  return Math.min(DOCK_MAX_WIDTH, Math.max(DOCK_MIN_WIDTH, Math.round(width)))
}

function readDockMap(): Record<string, DockPrefs> {
  const raw = storage('local')?.getItem(DOCK_KEY)
  if (raw === null || raw === undefined) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return {}
    const map: Record<string, DockPrefs> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (!isRecord(value)) continue
      if (typeof value.open !== 'boolean' || typeof value.width !== 'number') continue
      map[key] = { open: value.open, width: clampDockWidth(value.width) }
    }
    return map
  } catch {
    return {}
  }
}

/** 停靠面板偏好按编辑器标签单独存 localStorage，不污染 sessionStorage 的标签列表。 */
export function readDockPrefs(tabKey: string): DockPrefs {
  return readDockMap()[tabKey] ?? { open: false, width: DOCK_DEFAULT_WIDTH }
}

export function writeDockPrefs(tabKey: string, prefs: DockPrefs): void {
  try {
    const map = readDockMap()
    map[tabKey] = { open: prefs.open, width: clampDockWidth(prefs.width) }
    storage('local')?.setItem(DOCK_KEY, JSON.stringify(map))
  } catch {
    // 忽略。
  }
}

export function readAckedUpdates(): string[] {
  const raw = storage('local')?.getItem(ACK_KEY)
  if (raw === null || raw === undefined) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

export function writeAckedUpdates(ids: string[]): void {
  try {
    storage('local')?.setItem(ACK_KEY, JSON.stringify(ids))
  } catch {
    // 忽略。
  }
}

/** 外观偏好默认浅色；坏数据或存储不可用时同样回落到浅色。 */
export function readSchemePref(): SchemePref {
  const value = storage('local')?.getItem(SCHEME_KEY)
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'light'
}

export function writeSchemePref(pref: SchemePref): void {
  try {
    storage('local')?.setItem(SCHEME_KEY, pref)
  } catch {
    // 存储不可用时只丢失偏好，不影响主流程。
  }
}

/** 把「跟随系统」解析成实际外观；解析是纯函数，便于单测。 */
export function resolveScheme(pref: SchemePref, prefersDark: boolean): ResolvedScheme {
  if (pref === 'system') return prefersDark ? 'dark' : 'light'
  return pref
}

const AGENT_SECTIONS = ['model', 'instructions', 'skills', 'mcp', 'agents', 'engines'] as const

export type PersistedAgentSection = (typeof AGENT_SECTIONS)[number]

/** Agent 配置视图的当前分区；刷新后恢复。坏值回落到模型服务。 */
export function readAgentConfigSection(): PersistedAgentSection {
  const value = storage('local')?.getItem(AGENT_SECTION_KEY)
  return (AGENT_SECTIONS as readonly string[]).includes(value ?? '')
    ? (value as PersistedAgentSection)
    : 'model'
}

export function writeAgentConfigSection(section: PersistedAgentSection): void {
  try {
    storage('local')?.setItem(AGENT_SECTION_KEY, section)
  } catch {
    // 忽略。
  }
}

// ---------------------------------------------------------------------------
// v2 现场：按项目分键的 localStorage、本窗口 active 与迁移辅助
// ---------------------------------------------------------------------------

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

/** 字段级校验：坏字段回落默认值，其它合法字段照常保留。 */
function parseWorkspace(value: unknown): SerializableWorkspace | undefined {
  if (!isRecord(value)) return undefined
  return {
    openFiles: parseFiles(value.openFiles),
    activeFile: typeof value.activeFile === 'string' ? value.activeFile : null,
    treeView: value.treeView === 'changes' ? 'changes' : 'files',
    layout: clampLayout(
      isRecord(value.layout) ? (value.layout as Partial<WorkspaceLayout>) : {},
    ),
    hiddenShells: parseShells(value.hiddenShells),
    activeShell: parseShell(value.activeShell),
    activeChatId: typeof value.activeChatId === 'string' ? value.activeChatId : null,
    activeChatTerminal: parseShell(value.activeChatTerminal),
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
  if (value.type === 'project' && typeof value.key === 'string' && value.key !== '') {
    return { type: 'project', key: value.key }
  }
  if (value.type === 'agent-config') return { type: 'agent-config' }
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

/** v1 标签只读入口；迁移不得删除这两个键（§8.12）。 */
export function readV1Tabs(): PersistedTab[] {
  return readTabs()
}

export function readV1Dock(): Record<string, DockPrefs> {
  return readDockMap()
}

interface StoredChatDraft {
  text: string
  updatedAt: number
}

function readChatDraftMap(): Record<string, StoredChatDraft> {
  const raw = storage('local')?.getItem(CHAT_DRAFTS_KEY)
  if (raw === null || raw === undefined) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return {}
    const result: Record<string, StoredChatDraft> = {}
    for (const [key, entry] of Object.entries(parsed)) {
      if (key === '' || !isRecord(entry) || typeof entry.text !== 'string') continue
      const updatedAt =
        typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
          ? entry.updatedAt
          : 0
      result[key] = { text: entry.text.slice(0, MAX_CHAT_DRAFT_CHARS), updatedAt }
    }
    return result
  } catch {
    return {}
  }
}

/** 读取指定对话的未发送草稿；存储不可用或无草稿时返回空字符串。 */
export function readChatDraft(draftKey: string): string {
  if (draftKey === '') return ''
  return readChatDraftMap()[draftKey]?.text ?? ''
}

/** 保存或清空指定对话的草稿（按最近更新时间 LRU 上限 50 条）。 */
export function writeChatDraft(draftKey: string, text: string): void {
  if (draftKey === '') return
  const store = storage('local')
  if (store === undefined) return
  try {
    const map = readChatDraftMap()
    if (text === '') {
      if (!(draftKey in map)) return
      delete map[draftKey]
    } else {
      delete map[draftKey]
      map[draftKey] = {
        text: text.slice(0, MAX_CHAT_DRAFT_CHARS),
        updatedAt: Date.now(),
      }
      const keys = Object.keys(map)
      if (keys.length > MAX_CHAT_DRAFTS) {
        const sorted = keys.sort((left, right) => (map[left]?.updatedAt ?? 0) - (map[right]?.updatedAt ?? 0))
        for (const stale of sorted.slice(0, sorted.length - MAX_CHAT_DRAFTS)) delete map[stale]
      }
    }
    if (Object.keys(map).length === 0) store.removeItem(CHAT_DRAFTS_KEY)
    else store.setItem(CHAT_DRAFTS_KEY, JSON.stringify(map))
  } catch {
    // 隐私模式或配额满时静默降级，不阻断输入。
  }
}
