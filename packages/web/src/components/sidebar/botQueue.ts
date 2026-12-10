import {
  STARHIVE_BOT_ID,
  type BotDefinition,
  type DeviceSummary,
  type HostAgentSummary,
} from '@starhive/protocol'

import type { ActiveSelection } from '../../state/workspaceState'

export interface BotQueueItem {
  bot: BotDefinition
  hostDevice?: DeviceSummary
  hostLabel: string
  hostOffline: boolean
  summary?: HostAgentSummary
  lastInteractionMs: number
  lastSeq: number
  unread: boolean
  actionCount: number
  managedTaskCount: number
  runningTaskCount: number
  isRunning: boolean
  hasError: boolean
  snippet: string
}

export interface BotQueueResult {
  pinnedStarhive: BotQueueItem | null
  scenarios: BotQueueItem[]
  items: BotQueueItem[]
  actionCount: number
  unreadCount: number
  runningCount: number
  totalCount: number
}

const BOT_SEEN_KEY = 'starhive.v2.botSeenSeq'
const botSeenListeners = new Set<() => void>()

function readSeenMap(): Record<string, number> {
  try {
    const raw = localStorage.getItem(BOT_SEEN_KEY)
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
    localStorage.setItem(BOT_SEEN_KEY, JSON.stringify(bounded))
  } catch {
    // 隐私模式静默忽略
  }
}

export function readBotSeenSeq(botId: string): number | null {
  const map = readSeenMap()
  return typeof map[botId] === 'number' ? map[botId] : null
}

export function writeBotSeenSeq(botId: string, seq: number): void {
  if (!Number.isFinite(seq) || seq < 0) return
  const map = readSeenMap()
  if ((map[botId] ?? -1) >= seq) return
  map[botId] = seq
  writeSeenMap(map)
  for (const fn of botSeenListeners) fn()
}

export function seedBotSeenBaseline(botId: string, seq: number): void {
  if (!Number.isFinite(seq) || seq < 0) return
  const map = readSeenMap()
  if (typeof map[botId] === 'number') return
  map[botId] = seq
  writeSeenMap(map)
}

export function subscribeBotSeenSeq(listener: () => void): () => void {
  botSeenListeners.add(listener)
  return () => {
    botSeenListeners.delete(listener)
  }
}

function parseTimeMs(iso: string | undefined, fallbackMs: number): number {
  if (!iso) return fallbackMs
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : fallbackMs
}

function buildSnippet(
  bot: BotDefinition,
  hostLabel: string,
  hostOffline: boolean,
  summary: HostAgentSummary | undefined,
  onlineDeviceCount: number,
): string {
  if (hostOffline) return `宿主离线（${hostLabel}）`
  if (summary?.previewText && summary.previewText.trim().length > 0) return summary.previewText
  if (summary?.turnState === 'running') return '正在思考与调度控制面…'
  if (summary !== undefined && summary.activeTasksCount > 0) {
    return `${summary.activeTasksCount} 个活跃任务进行中`
  }
  if (bot.kind === 'starhive') {
    return onlineDeviceCount > 0 ? `${onlineDeviceCount} 台设备在线 · 全局总控` : '集群创世总控代理'
  }
  if (bot.description.trim().length > 0) return bot.description.trim()
  return `宿主: ${hostLabel}`
}

/**
 * 汇总左侧「Scenario」Tab 队列：
 * - `bot:starhive` 置顶；
 * - 其余 `scenario` Bot 严格按最后有意义交互时间（`summary.updatedAt` / `bot.updatedAt`）倒序排列；
 * - 追踪未读 `seenSeq`、需拍板数量、运行态与宿主离线降级。
 */
export function selectSidebarBotQueue(options: {
  bots: readonly BotDefinition[]
  devices: readonly DeviceSummary[]
  summaries?: Readonly<Record<string, HostAgentSummary>>
  offlineBotIds?: ReadonlySet<string>
  active: ActiveSelection
  readSeenSeq?: (botId: string) => number | null
}): BotQueueResult {
  const {
    bots,
    devices,
    summaries = {},
    offlineBotIds = new Set<string>(),
    active,
    readSeenSeq = readBotSeenSeq,
  } = options

  const deviceById = new Map(devices.map(d => [d.deviceId, d]))
  const onlineDeviceCount = devices.filter(d => d.status === 'online').length

  let pinnedStarhive: BotQueueItem | null = null
  const scenarios: BotQueueItem[] = []

  for (const bot of bots) {
    if (bot.archived === true || bot.kind === 'host') continue
    const hostDevice = deviceById.get(bot.hostDeviceId)
    const hostLabel = hostDevice?.hostname ?? bot.hostDeviceId
    const hostOffline =
      hostDevice !== undefined ? hostDevice.status !== 'online' : offlineBotIds.has(bot.id)
    const summary = summaries[bot.id]
    const lastSeq = summary?.lastSeq ?? 0
    const selected = active?.type === 'bot' && active.botId === bot.id
    const seenSeq = readSeenSeq(bot.id)
    const unread = !selected && lastSeq > 0 && seenSeq !== null && lastSeq > seenSeq
    const actionCount =
      (summary?.pendingDecisionsCount ?? 0) +
      (summary?.unconfirmedTasksCount ?? 0) +
      (summary?.pendingProposalsCount ?? 0)
    const managedTaskCount = hostOffline ? 0 : (summary?.activeTasksCount ?? 0)
    const runningTaskCount = hostOffline
      ? 0
      : Math.min(managedTaskCount, summary?.runningTasksCount ?? 0)
    const isRunning = summary?.turnState === 'running'
    const hasError = summary?.turnState === 'error'
    const lastInteractionMs = parseTimeMs(summary?.updatedAt, bot.updatedAt)
    const snippet = buildSnippet(bot, hostLabel, hostOffline, summary, onlineDeviceCount)

    const item: BotQueueItem = {
      bot,
      ...(hostDevice !== undefined ? { hostDevice } : {}),
      hostLabel,
      hostOffline,
      ...(summary !== undefined ? { summary } : {}),
      lastInteractionMs,
      lastSeq,
      unread,
      actionCount,
      managedTaskCount,
      runningTaskCount,
      isRunning,
      hasError,
      snippet,
    }

    if (bot.id === STARHIVE_BOT_ID || bot.kind === 'starhive') {
      pinnedStarhive = item
    } else {
      scenarios.push(item)
    }
  }

  scenarios.sort((a, b) => {
    if (b.lastInteractionMs !== a.lastInteractionMs) {
      return b.lastInteractionMs - a.lastInteractionMs
    }
    return a.bot.name.localeCompare(b.bot.name)
  })

  const items = pinnedStarhive !== null ? [pinnedStarhive, ...scenarios] : scenarios
  let totalAction = 0
  let totalUnread = 0
  let totalRunning = 0
  for (const item of items) {
    if (item.actionCount > 0) totalAction += 1
    if (item.unread) totalUnread += 1
    if (item.isRunning) totalRunning += 1
  }

  return {
    pinnedStarhive,
    scenarios,
    items,
    actionCount: totalAction,
    unreadCount: totalUnread,
    runningCount: totalRunning,
    totalCount: items.length,
  }
}
