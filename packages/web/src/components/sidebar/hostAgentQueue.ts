import type { DeviceSummary, HostAgentSummary } from '@starhive/protocol'

import { basename } from '../../copy'
import { projectKey } from '../../state/projects'
import type { ActiveSelection, DeviceGroups, WorkspaceState } from '../../state/workspaceState'

export type HostQueueBucket = 'action' | 'respond' | 'active' | 'idle'

export interface HostQueueItem {
  key: string
  seenKey: string
  deviceId: string
  device: DeviceSummary
  offline: boolean
  scopeKind: 'device' | 'project'
  projectKey?: string
  projectPath?: string
  name: string
  duplicateName: boolean
  summary: HostAgentSummary
  /** 该条目是否来自 broker 下发的真实 HostAgentSummary（离线或旧版本设备为 false）。 */
  hasSummary: boolean
  /** 设备托管项目总数（设备级条目有值）。 */
  projectCount: number
  /** 设备游离终端会话数（设备级条目有值）。 */
  looseCount: number
  bucket: HostQueueBucket
  unread: boolean
  needsDecision: boolean
  needsConfirmation: boolean
  needsProposal: boolean
  hasError: boolean
  isRunning: boolean
}

export interface HostQueueResult {
  items: HostQueueItem[]
  byDeviceId: Record<string, HostQueueItem>
  byProjectKey: Record<string, HostQueueItem>
  actionCount: number
  respondCount: number
  attentionCount: number
  unreadCount: number
  runningCount: number
  totalCount: number
}

const HOST_SEEN_KEY = 'starhive.v2.hostSeenSeq'
const hostSeenListeners = new Set<() => void>()

function normalizePath(p: string): string {
  return p.replace(/[\\/]+$/, '')
}

export function hostSeenStorageKey(deviceId: string, hostId: string): string {
  return `${deviceId}\u0000${hostId}`
}

function readSeenMap(): Record<string, number> {
  try {
    const raw = localStorage.getItem(HOST_SEEN_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function writeSeenMap(map: Record<string, number>): void {
  try {
    const entries = Object.entries(map)
    const bounded = entries.length > 400 ? Object.fromEntries(entries.slice(-300)) : map
    localStorage.setItem(HOST_SEEN_KEY, JSON.stringify(bounded))
  } catch {
    // 隐私模式静默忽略
  }
}

export function readHostSeenSeq(seenKey: string): number | null {
  const map = readSeenMap()
  return typeof map[seenKey] === 'number' ? map[seenKey] : null
}

export function writeHostSeenSeq(seenKey: string, seq: number): void {
  if (!Number.isFinite(seq) || seq < 0) return
  const map = readSeenMap()
  if ((map[seenKey] ?? -1) >= seq) return
  map[seenKey] = seq
  writeSeenMap(map)
  for (const fn of hostSeenListeners) fn()
}

export function seedHostSeenBaseline(seenKey: string, seq: number): void {
  if (!Number.isFinite(seq) || seq < 0) return
  const map = readSeenMap()
  if (typeof map[seenKey] === 'number') return
  map[seenKey] = seq
  writeSeenMap(map)
}

export function subscribeHostSeenSeq(listener: () => void): () => void {
  hostSeenListeners.add(listener)
  return () => {
    hostSeenListeners.delete(listener)
  }
}

export function isHostItemSelected(
  item: Pick<HostQueueItem, 'scopeKind' | 'deviceId' | 'projectKey'>,
  active: ActiveSelection,
  workspaces?: Record<string, WorkspaceState>,
): boolean {
  if (item.scopeKind === 'device') {
    return active?.type === 'device' && active.deviceId === item.deviceId
  }
  return (
    active?.type === 'project' &&
    item.projectKey !== undefined &&
    active.key === item.projectKey &&
    (workspaces?.[item.projectKey]?.activeChatId ?? null) === null
  )
}

function parseInteractionTimeMs(value: string): number | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

const FALLBACK_COMPRESSION = {
  estimatedTokens: 0,
  softBudgetTokens: 80000,
  hardBudgetTokens: 120000,
  compressedSpans: 0,
  prunedToolResults: 0,
  archiveDigestCount: 0,
  memoryBytes: 0,
} as const

function buildFallbackDeviceSummary(device: DeviceSummary): HostAgentSummary {
  return {
    hostId: 'device',
    scope: { kind: 'device' },
    title: device.hostname,
    turnState: 'idle',
    modelSelection: {},
    lastSeq: 0,
    pendingDecisionsCount: 0,
    pendingProposalsCount: 0,
    activeTasksCount: 0,
    enabledCronsCount: 0,
    compression: FALLBACK_COMPRESSION,
    updatedAt: device.lastSeenAt ?? '',
  }
}

/** 汇总全量设备与 Host Agent 摘要，按最后交互时间倒序排列供侧栏 Host Tab 展示（离线/旧版本设备永不丢失）。 */
export function selectSidebarHostQueue(options: {
  groups: readonly DeviceGroups[]
  hostAgentsByDevice?: Record<string, HostAgentSummary[]>
  active: ActiveSelection
  workspaces?: Record<string, WorkspaceState>
  readSeenSeq?: (seenKey: string) => number | null
}): HostQueueResult {
  const {
    groups,
    hostAgentsByDevice,
    active,
    workspaces,
    readSeenSeq = readHostSeenSeq,
  } = options

  const byDeviceId: Record<string, HostQueueItem> = {}
  const byProjectKey: Record<string, HostQueueItem> = {}

  const projectNameCounts = new Map<string, number>()
  const managedProjectsByDevice = new Map<string, Set<string>>()
  for (const group of groups) {
    const set = new Set<string>()
    for (const proj of group.groups) {
      const norm = normalizePath(proj.path)
      set.add(norm)
      const name = basename(proj.path)
      projectNameCounts.set(name, (projectNameCounts.get(name) ?? 0) + 1)
    }
    managedProjectsByDevice.set(group.device.deviceId, set)
  }

  const entriesWithTime: Array<{ item: HostQueueItem; lastInteractionMs: number | null }> = []

  for (const group of groups) {
    const device = group.device
    const offline = device.status !== 'online'
    const rawAgents = hostAgentsByDevice?.[device.deviceId] ?? []
    const managedSet = managedProjectsByDevice.get(device.deviceId) ?? new Set<string>()
    const hasDeviceSummary = rawAgents.some(a => a.scope.kind === 'device')
    const entries: Array<{ summary: HostAgentSummary; hasSummary: boolean }> = rawAgents.map(
      summary => ({ summary, hasSummary: true }),
    )
    if (!hasDeviceSummary) {
      entries.push({ summary: buildFallbackDeviceSummary(device), hasSummary: false })
    }

    for (const { summary, hasSummary } of entries) {
      let pKey: string | undefined
      let pPath: string | undefined
      let name = device.hostname
      let duplicateName = false

      if (summary.scope.kind === 'project') {
        pPath = normalizePath(summary.scope.projectPath)
        // 仅展示仍在当前设备托管列表中的项目，避免已移除项目残留
        if (managedSet.size > 0 && !managedSet.has(pPath)) continue
        pKey = projectKey(device.deviceId, pPath)
        name = basename(pPath)
        duplicateName = (projectNameCounts.get(name) ?? 0) > 1
      }
      const isProject = summary.scope.kind === 'project'

      const seenKey = hostSeenStorageKey(device.deviceId, summary.hostId)
      const selected = isHostItemSelected(
        {
          scopeKind: summary.scope.kind,
          deviceId: device.deviceId,
          ...(pKey !== undefined ? { projectKey: pKey } : {}),
        },
        active,
        workspaces,
      )
      const seenSeq = readSeenSeq(seenKey)
      const unread =
        !offline &&
        !selected &&
        hasSummary &&
        summary.lastSeq > 0 &&
        seenSeq !== null &&
        summary.lastSeq > seenSeq

      const needsDecision = !offline && summary.pendingDecisionsCount > 0
      const needsConfirmation = !offline && (summary.unconfirmedTasksCount ?? 0) > 0
      const needsProposal = !offline && summary.pendingProposalsCount > 0
      const hasError = !offline && summary.turnState === 'error'
      const isRunning = !offline && summary.turnState === 'running'

      let bucket: HostQueueBucket = 'idle'
      if (needsDecision || needsConfirmation || needsProposal) {
        bucket = 'action'
      } else if (hasError || unread) {
        bucket = 'respond'
      } else if (
        !offline &&
        (isRunning || summary.activeTasksCount > 0 || summary.enabledCronsCount > 0)
      ) {
        bucket = 'active'
      }

      const item: HostQueueItem = {
        key: `${device.deviceId}::${summary.hostId}`,
        seenKey,
        deviceId: device.deviceId,
        device,
        offline,
        scopeKind: summary.scope.kind,
        ...(pKey !== undefined ? { projectKey: pKey } : {}),
        ...(pPath !== undefined ? { projectPath: pPath } : {}),
        name,
        duplicateName,
        summary,
        hasSummary,
        projectCount: isProject ? 0 : group.groups.length,
        looseCount: isProject ? 0 : group.loose.length,
        bucket,
        unread,
        needsDecision,
        needsConfirmation,
        needsProposal,
        hasError,
        isRunning,
      }

      if (isProject && pKey !== undefined) {
        byProjectKey[pKey] = item
      } else if (!isProject) {
        byDeviceId[device.deviceId] = item
      }
      entriesWithTime.push({
        item,
        lastInteractionMs: parseInteractionTimeMs(summary.updatedAt),
      })
    }
  }

  entriesWithTime.sort((a, b) => {
    if (a.lastInteractionMs !== null && b.lastInteractionMs !== null) {
      if (a.lastInteractionMs !== b.lastInteractionMs) {
        return b.lastInteractionMs - a.lastInteractionMs
      }
    } else if (a.lastInteractionMs !== null) {
      return -1
    } else if (b.lastInteractionMs !== null) {
      return 1
    }
    if (a.item.offline !== b.item.offline) {
      return a.item.offline ? 1 : -1
    }
    const nameDiff = a.item.name.localeCompare(b.item.name)
    if (nameDiff !== 0) return nameDiff
    return a.item.key.localeCompare(b.item.key)
  })

  const items = entriesWithTime.map(entry => entry.item)

  const actionCount = items.filter(i => i.bucket === 'action').length
  const respondCount = items.filter(i => i.bucket === 'respond').length
  const unreadCount = items.filter(i => i.unread).length
  const runningCount = items.filter(i => i.isRunning).length

  return {
    items,
    byDeviceId,
    byProjectKey,
    actionCount,
    respondCount,
    attentionCount: actionCount + respondCount,
    unreadCount,
    runningCount,
    totalCount: items.length,
  }
}
