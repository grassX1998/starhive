import type { ChatEngine, SessionKind } from '@starhive/protocol'

import type { Tab } from './appState'

const CWD_PREFIX = 'starhive.cwd.'
const TABS_KEY = 'starhive.tabs'
const ACK_KEY = 'starhive.updateAck'
const DOCK_KEY = 'starhive.editorDock'
const SCHEME_KEY = 'starhive.appearance'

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

const SESSION_KINDS: readonly SessionKind[] = ['shell', 'codex', 'claude', 'opencode']
const CHAT_ENGINES: readonly ChatEngine[] = ['claude', 'codex', 'opencode']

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
