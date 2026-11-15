import type { SessionKind } from '@starhive/protocol'

import type { Tab } from './appState'

const CWD_PREFIX = 'starhive.cwd.'
const TABS_KEY = 'starhive.tabs'
const ACK_KEY = 'starhive.updateAck'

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

export interface PersistedTab {
  deviceId: string
  session: string
  kind: SessionKind
  cwd: string
  displayName: string
}

export function readTabs(): PersistedTab[] {
  const raw = storage('session')?.getItem(TABS_KEY)
  if (raw === null || raw === undefined) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is PersistedTab => {
      if (typeof item !== 'object' || item === null) return false
      const record = item as Record<string, unknown>
      return (
        typeof record.deviceId === 'string' &&
        typeof record.session === 'string' &&
        (record.kind === 'shell' || record.kind === 'codex' || record.kind === 'claude') &&
        typeof record.cwd === 'string' &&
        typeof record.displayName === 'string'
      )
    })
  } catch {
    return []
  }
}

export function writeTabs(tabs: Tab[]): void {
  try {
    const persisted: PersistedTab[] = tabs.map(tab => ({
      deviceId: tab.deviceId,
      session: tab.session,
      kind: tab.kind,
      cwd: tab.cwd,
      displayName: tab.displayName,
    }))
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
