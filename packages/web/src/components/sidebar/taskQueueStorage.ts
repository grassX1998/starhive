export type SidebarTab = 'scenarios' | 'hosts'
export type TaskQueueScope = 'tasks' | 'all'

export const SIDEBAR_TAB_KEY = 'starhive.v2.sidebarTab'
export const SIDEBAR_TASK_SCOPE_KEY = 'starhive.v2.sidebarTaskScope'
export const SIDEBAR_TASK_SUBTASKS_EXPANDED_KEY = 'starhive.v2.sidebarTaskSubtasksExpanded'
export const SIDEBAR_ATTENTION_COLLAPSED_KEY = 'starhive.v2.attentionInboxCollapsed'
export const SIDEBAR_ATTENTION_RATIO_KEY = 'starhive.v2.attentionInboxRatio'
export const DEFAULT_ATTENTION_INBOX_RATIO = 0.36
export const MIN_ATTENTION_INBOX_RATIO = 0.22
export const MAX_ATTENTION_INBOX_RATIO = 0.6

export function readSidebarTab(): SidebarTab {
  try {
    const raw = localStorage.getItem(SIDEBAR_TAB_KEY)
    if (raw === 'hosts') return 'hosts'
    return 'scenarios'
  } catch {
    return 'scenarios'
  }
}

export function writeSidebarTab(tab: SidebarTab): void {
  try {
    localStorage.setItem(SIDEBAR_TAB_KEY, tab)
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}

export function readSidebarTaskScope(): TaskQueueScope {
  try {
    return localStorage.getItem(SIDEBAR_TASK_SCOPE_KEY) === 'all' ? 'all' : 'tasks'
  } catch {
    return 'tasks'
  }
}

export function writeSidebarTaskScope(scope: TaskQueueScope): void {
  try {
    localStorage.setItem(SIDEBAR_TASK_SCOPE_KEY, scope)
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}

export function readSidebarTaskSubtasksExpanded(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(SIDEBAR_TASK_SUBTASKS_EXPANDED_KEY)
    if (raw === null || raw === '') return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const result: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (value === true) result[key] = true
    }
    return result
  } catch {
    return {}
  }
}

export function writeSidebarTaskSubtasksExpanded(map: Record<string, boolean>): void {
  try {
    const compacted: Record<string, true> = {}
    for (const [key, value] of Object.entries(map)) {
      if (value) compacted[key] = true
    }
    if (Object.keys(compacted).length === 0) {
      localStorage.removeItem(SIDEBAR_TASK_SUBTASKS_EXPANDED_KEY)
    } else {
      localStorage.setItem(SIDEBAR_TASK_SUBTASKS_EXPANDED_KEY, JSON.stringify(compacted))
    }
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}

export function readAttentionInboxCollapsed(): boolean | null {
  try {
    const raw = localStorage.getItem(SIDEBAR_ATTENTION_COLLAPSED_KEY)
    if (raw === '1') return true
    if (raw === '0') return false
    return null
  } catch {
    return null
  }
}

export function writeAttentionInboxCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_ATTENTION_COLLAPSED_KEY, collapsed ? '1' : '0')
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}

export function clampAttentionInboxRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_ATTENTION_INBOX_RATIO
  return Math.min(MAX_ATTENTION_INBOX_RATIO, Math.max(MIN_ATTENTION_INBOX_RATIO, ratio))
}

export function readAttentionInboxRatio(): number {
  try {
    const raw = localStorage.getItem(SIDEBAR_ATTENTION_RATIO_KEY)
    if (raw === null) return DEFAULT_ATTENTION_INBOX_RATIO
    const parsed = Number.parseFloat(raw)
    if (!Number.isFinite(parsed)) return DEFAULT_ATTENTION_INBOX_RATIO
    return clampAttentionInboxRatio(parsed)
  } catch {
    return DEFAULT_ATTENTION_INBOX_RATIO
  }
}

export function writeAttentionInboxRatio(ratio: number): void {
  try {
    localStorage.setItem(
      SIDEBAR_ATTENTION_RATIO_KEY,
      clampAttentionInboxRatio(ratio).toFixed(3),
    )
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}
