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

export interface HostQueueSection {
  bucket: HostQueueBucket
  label: string
  items: HostQueueItem[]
}

export interface HostQueueResult {
  items: HostQueueItem[]
  sections: HostQueueSection[]
  idleItems: HostQueueItem[]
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

const BUCKET_LABELS: Record<HostQueueBucket, string> = {
  action: '需拍板与审阅',
  respond: '新回复与异常',
  active: '托管中',
  idle: '空闲',
}

const BUCKET_RANK: Record<HostQueueBucket, number> = {
  action: 0,
  respond: 1,
  active: 2,
  idle: 3,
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

/** 汇总全量设备与 Host Agent 摘要，按紧迫度分区供侧栏 Host Tab 展示（离线/旧版本设备永不丢失）。 */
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

  const ranked: Array<{ item: HostQueueItem; subRank: number }> = []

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
      let subRank = 3
      if (needsDecision || needsConfirmation || needsProposal) {
        bucket = 'action'
        subRank = needsDecision ? 0 : needsConfirmation ? 1 : 2
      } else if (hasError || unread) {
        bucket = 'respond'
        subRank = hasError ? 0 : 1
      } else if (
        !offline &&
        (isRunning || summary.activeTasksCount > 0 || summary.enabledCronsCount > 0)
      ) {
        bucket = 'active'
        subRank = isRunning ? 0 : summary.activeTasksCount > 0 ? 1 : 2
      } else {
        bucket = 'idle'
        subRank = offline ? 2 : hasSummary && summary.lastSeq > 0 ? 0 : 1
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
      ranked.push({ item, subRank })
    }
  }

  ranked.sort((a, b) => {
    const bDiff = BUCKET_RANK[a.item.bucket] - BUCKET_RANK[b.item.bucket]
    if (bDiff !== 0) return bDiff
    if (a.subRank !== b.subRank) return a.subRank - b.subRank
    const timeDiff = b.item.summary.updatedAt.localeCompare(a.item.summary.updatedAt)
    if (timeDiff !== 0) return timeDiff
    return a.item.name.localeCompare(b.item.name)
  })

  const items = ranked.map(r => r.item)
  const sections: HostQueueSection[] = []
  for (const bucket of ['action', 'respond', 'active'] as const) {
    const bucketItems = items.filter(item => item.bucket === bucket)
    if (bucketItems.length > 0) {
      sections.push({ bucket, label: BUCKET_LABELS[bucket], items: bucketItems })
    }
  }
  const idleItems = items.filter(item => item.bucket === 'idle')

  const actionCount = items.filter(i => i.bucket === 'action').length
  const respondCount = items.filter(i => i.bucket === 'respond').length
  const unreadCount = items.filter(i => i.unread).length
  const runningCount = items.filter(i => i.isRunning).length

  return {
    items,
    sections,
    idleItems,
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
