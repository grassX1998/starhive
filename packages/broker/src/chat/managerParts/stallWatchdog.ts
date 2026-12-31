import { stat } from 'node:fs/promises'

import type { ChatStallLevel, ChatStreamEvent, ChatSummary, TaskIntent } from '@starhive/protocol'

import type { Logger } from '../../log.js'
import { chatPaths, listChatMetas, loadChatState, readChatMeta, type ChatMeta } from '../log.js'
import { countRunningTasks, type ReconstructedChat } from '../storage/state-reducer.js'
import type {
  ChatActivitySnapshot,
  ChatRuntime,
  StallThresholdConfig,
  StallWatchdogOptions,
  TaskStalledNotice,
} from './types.js'

export const DEFAULT_STALL_SCAN_INTERVAL_MS = 30_000
export const DEFAULT_STALL_THRESHOLDS: StallThresholdConfig = {
  noToolWarnMs: 5 * 60_000,
  noToolCriticalMs: 15 * 60_000,
  withToolWarnMs: 8 * 60_000,
  withToolCriticalMs: 20 * 60_000,
}

/** `agy` 含活跃子代理/后台任务或 Orchestrator 模型会话的放宽静默阈值，减少长程执行误报。 */
export const AGY_LONG_RUNNING_STALL_THRESHOLDS: StallThresholdConfig = {
  noToolWarnMs: 12 * 60_000,
  noToolCriticalMs: 30 * 60_000,
  withToolWarnMs: 15 * 60_000,
  withToolCriticalMs: 45 * 60_000,
}

export function isAgyOrchestratorModel(modelId: string | undefined): boolean {
  return typeof modelId === 'string' && modelId.trim().toLowerCase().startsWith('gemini-pro-orchestrator')
}

const ACTIVE_TOOL_SUMMARY_MAX_CHARS = 200
const SUBSTANTIVE_ACTIVITY_TYPES = new Set<ChatStreamEvent['type']>([
  'text_delta', 'reasoning_delta', 'tool_call', 'tool_output', 'message', 'usage',
  'todo', 'file_diff', 'approval_req', 'approval_res', 'question_req', 'question_res',
])

function truncateSummary(text: string, maxChars = ACTIVE_TOOL_SUMMARY_MAX_CHARS): string {
  const clean = text.replace(/[\r\n]+/g, ' ').trim()
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1)}…`
}

function formatToolLabel(name: string, title?: string): string {
  return truncateSummary(title !== undefined && title.trim().length > 0 ? `${name}: ${title.trim()}` : name)
}

/** 切离 running 或 host 退出时清空内存态活跃度与卡死标记（0 磁盘写入）。 */
export function resetChatActivity(runtime: ChatRuntime): boolean {
  const had = runtime.stallLevel !== 'none' || runtime.runningSinceMs !== null
  runtime.runningSinceMs = null; runtime.lastActivityAtMs = null; runtime.lastActivityKind = null
  runtime.activeToolSummary = null; runtime.activeTools.clear()
  runtime.stallLevel = 'none'; runtime.stalledSinceMs = null; runtime.stallMutedTurnId = null; runtime.currentTurnId = null
  return had
}

/** 在 handleLiveEvent 中更新内存态活跃度；收到实质性流式事件自动复位 stallLevel。 */
export function observeChatActivityEvent(
  runtime: ChatRuntime,
  seq: number,
  event: ChatStreamEvent,
  nowMs: number,
): { summaryDirty: boolean } {
  if (event.type === 'turn_state') {
    if (event.state === 'running') {
      const prevStall = runtime.stallLevel
      if (runtime.runningSinceMs === null) {
        runtime.runningSinceMs = nowMs
        runtime.currentTurnId = `t${seq}`
      }
      runtime.lastActivityAtMs = nowMs
      runtime.lastActivityKind = 'turn_state'
      runtime.stallLevel = 'none'
      runtime.stalledSinceMs = null
      return { summaryDirty: prevStall !== 'none' }
    }
    const hadStall = runtime.stallLevel !== 'none'
    resetChatActivity(runtime)
    return { summaryDirty: hadStall }
  }
  if (!SUBSTANTIVE_ACTIVITY_TYPES.has(event.type)) return { summaryDirty: false }
  if (event.type === 'tool_call') {
    if (event.status === 'started' || event.status === 'running') {
      runtime.activeTools.set(event.id, formatToolLabel(event.name, event.summary))
    } else {
      runtime.activeTools.delete(event.id)
    }
    runtime.activeToolSummary = runtime.activeTools.size > 0 ? truncateSummary([...runtime.activeTools.values()].join(', ')) : null
  }
  runtime.lastActivityAtMs = nowMs
  runtime.lastActivityKind = event.type
  if (runtime.stallLevel !== 'none') {
    runtime.stallLevel = 'none'
    runtime.stalledSinceMs = null
    return { summaryDirty: true }
  }
  return { summaryDirty: false }
}

/**
 * 冷启动/重连水合内存态活跃度：以 `events.jsonl` mtimeMs（钳位至 `<= nowMs`）保留真实最后落盘时间，
 * 避免 Broker 自动更新重连后将 20m 卡死计时重置为 `nowMs`；不覆盖已由实时流更新的活跃时间。
 */
export async function hydrateChatActivityFromState(
  root: string,
  runtime: ChatRuntime,
  meta: ChatMeta,
  state: Pick<ReconstructedChat, 'turnState' | 'runningTools' | 'lastSeq'>,
  nowMs: number,
): Promise<boolean> {
  if (state.turnState !== 'running') return false
  const metaUpdatedMs = Date.parse(meta.updatedAt)
  const fallbackMs = Number.isFinite(metaUpdatedMs) ? Math.min(metaUpdatedMs, nowMs) : nowMs
  const eventsStat = await stat(chatPaths(root, meta.chatId).eventsPath).catch(() => null)
  const diskActivityMs =
    eventsStat !== null && Number.isFinite(eventsStat.mtimeMs)
      ? Math.min(eventsStat.mtimeMs, nowMs)
      : fallbackMs

  let hydrated = false
  if (runtime.runningSinceMs === null) {
    runtime.runningSinceMs = Math.min(fallbackMs, diskActivityMs)
    hydrated = true
  }
  if (runtime.lastActivityAtMs === null) {
    runtime.lastActivityAtMs = diskActivityMs
    runtime.lastActivityKind ??= 'hydrated'
    hydrated = true
  }
  if (runtime.currentTurnId === null) {
    runtime.currentTurnId = `t${state.lastSeq}`
    hydrated = true
  }
  if (state.runningTools.size > 0) {
    for (const [id, tool] of state.runningTools) {
      if (!runtime.activeTools.has(id)) {
        runtime.activeTools.set(id, formatToolLabel(tool.name, tool.summary))
        hydrated = true
      }
    }
    if (runtime.activeTools.size > 0 && runtime.activeToolSummary === null) {
      runtime.activeToolSummary = truncateSummary([...runtime.activeTools.values()].join(', '))
      hydrated = true
    }
  }
  return hydrated
}

/** 读取内存态活跃度快照（非 running 时返回 undefined）。 */
export function buildChatActivitySnapshot(
  runtime: ChatRuntime | undefined,
  nowMs: number,
): ChatActivitySnapshot | undefined {
  if (runtime === undefined || runtime.runningSinceMs === null) return undefined
  const lastMs = runtime.lastActivityAtMs ?? runtime.runningSinceMs
  return {
    runningSince: new Date(runtime.runningSinceMs).toISOString(),
    lastActivityAt: new Date(lastMs).toISOString(),
    silentMs: Math.max(0, nowMs - lastMs),
    stallLevel: runtime.stallLevel,
    ...(runtime.stalledSinceMs !== null ? { stalledSince: new Date(runtime.stalledSinceMs).toISOString() } : {}),
    ...(runtime.activeToolSummary !== null ? { activeToolSummary: runtime.activeToolSummary } : {}),
    ...(runtime.stallMutedTurnId !== null ? { stallMutedTurnId: runtime.stallMutedTurnId } : {}),
    ...(runtime.currentTurnId !== null ? { currentTurnId: runtime.currentTurnId } : {}),
  }
}

/** 将内存态活跃度/卡死字段附加到 ChatSummary（仅 running 时输出，保持向后兼容）。 */
export function applyRuntimeActivityToSummary(
  summary: ChatSummary,
  runtime: ChatRuntime | undefined,
  nowMs: number,
): ChatSummary {
  if (summary.turnState !== 'running') return summary
  const snap = buildChatActivitySnapshot(runtime, nowMs)
  if (snap === undefined) return summary
  summary.runningSince = snap.runningSince
  summary.lastActivityAt = snap.lastActivityAt
  summary.stallLevel = snap.stallLevel
  if (snap.stalledSince !== undefined) summary.stalledSince = snap.stalledSince
  if (snap.activeToolSummary !== undefined) summary.activeToolSummary = snap.activeToolSummary
  if (snap.stallMutedTurnId !== undefined) summary.stallMutedTurnId = snap.stallMutedTurnId
  return summary
}

/** 方案 B 只读探针安全门禁：严禁对 execute / ops 任务触发任何自动 steer 或中断。 */
export function isReadonlyStallProbeAllowed(meta: {
  taskIntent?: TaskIntent
  workspace?: { readonly?: boolean }
}): boolean {
  if (meta.taskIntent === 'execute' || meta.taskIntent === 'ops') return false
  return meta.workspace?.readonly === true || meta.taskIntent === 'explore' || meta.taskIntent === 'plan'
}

export interface StallWatchdogInspectResult {
  meta: ChatMeta
  state: Pick<ReconstructedChat, 'turnState' | 'pending' | 'questions' | 'runningTools' | 'lastSeq'> & {
    model?: ReconstructedChat['model']
  }
}

export interface StallWatchdogDeps {
  root: string
  logger: Logger
  now: () => Date
  runtimes: Map<string, ChatRuntime>
  knownTurnStates: Map<string, string>
  runtimeFor?: (chatId: string) => ChatRuntime
  isStopping: () => boolean
  recoverAfterHostDeath: (runtime: ChatRuntime) => Promise<void>
  onStallStateChanged: (chatId: string) => void
  onTaskStalled?: (notice: TaskStalledNotice) => void
  sendReadonlyProbe?: (chatId: string, turnId: string) => Promise<void>
  inspectChat?: (chatId: string) => Promise<StallWatchdogInspectResult | null>
  options?: StallWatchdogOptions
}

export interface StallWatchdog {
  start(): void
  stop(): void
  scanOnce(): Promise<void>
  clearChat(chatId: string): void
}

export function createStallWatchdog(deps: StallWatchdogDeps): StallWatchdog {
  const scanIntervalMs = Math.max(1_000, deps.options?.scanIntervalMs ?? DEFAULT_STALL_SCAN_INTERVAL_MS)
  const enableReadonlyProbe = deps.options?.enableReadonlyProbe === true
  const triggeredKeys = new Set<string>()
  const probedTurns = new Set<string>()
  let timer: NodeJS.Timeout | null = null
  let scanning = false
  let initialDiskScanDone = false

  const inspectChat =
    deps.inspectChat ??
    (async (chatId: string): Promise<StallWatchdogInspectResult | null> => {
      const meta = await readChatMeta(deps.root, chatId).catch(() => null)
      if (meta === null) return null
      const loaded = await loadChatState(deps.root, meta).catch(() => null)
      return loaded === null ? null : { meta, state: loaded.state }
    })

  function pruneTurnKeys(chatId: string, activeTurnId?: string): void {
    const prefix = `${chatId}:`
    const keepPrefix = activeTurnId !== undefined ? `${chatId}:${activeTurnId}` : null
    for (const key of triggeredKeys) {
      if (key.startsWith(prefix) && (keepPrefix === null || !key.startsWith(`${keepPrefix}:`))) triggeredKeys.delete(key)
    }
    for (const key of probedTurns) {
      if (key.startsWith(prefix) && (keepPrefix === null || key !== keepPrefix)) probedTurns.delete(key)
    }
  }

  async function scanOneChat(chatId: string, nowMs: number): Promise<void> {
    const runtime = deps.runtimes.get(chatId)
    if (runtime === undefined || runtime.stopping) return
    if (!runtime.connected) {
      resetChatActivity(runtime)
      pruneTurnKeys(chatId)
      await deps.recoverAfterHostDeath(runtime).catch(err => {
        deps.logger.warn(`stall watchdog host recovery failed (${chatId}): ${(err as Error).message}`)
      })
      return
    }
    const inspected = await inspectChat(chatId)
    if (
      inspected === null ||
      inspected.meta.closedAt !== undefined ||
      inspected.meta.archived === true ||
      inspected.state.turnState !== 'running'
    ) {
      if (resetChatActivity(runtime)) deps.onStallStateChanged(chatId)
      pruneTurnKeys(chatId)
      return
    }
    const { meta, state } = inspected
    if (state.pending.size > 0 || state.questions.size > 0) {
      runtime.lastActivityAtMs = nowMs
      if (runtime.stallLevel !== 'none') {
        runtime.stallLevel = 'none'
        runtime.stalledSinceMs = null
        deps.onStallStateChanged(chatId)
      }
      return
    }
    if (runtime.runningSinceMs === null || runtime.lastActivityAtMs === null) {
      await hydrateChatActivityFromState(deps.root, runtime, meta, state, nowMs)
    }
    if (runtime.runningSinceMs === null) runtime.runningSinceMs = nowMs
    if (runtime.lastActivityAtMs === null) runtime.lastActivityAtMs = runtime.runningSinceMs
    const turnId = runtime.currentTurnId ?? `t${state.lastSeq}`
    runtime.currentTurnId = turnId
    pruneTurnKeys(chatId, turnId)

    const hasRunningTools = state.runningTools.size > 0 || runtime.activeTools.size > 0
    if (hasRunningTools && runtime.activeToolSummary === null && state.runningTools.size > 0) {
      runtime.activeToolSummary = truncateSummary(
        [...state.runningTools.values()].map(t => formatToolLabel(t.name, t.summary)).join(', '),
      )
    }
    const bgCounts = countRunningTasks(state.runningTools, state.turnState)
    const isAgyLongRunning =
      meta.engine === 'agy' &&
      (bgCounts.runningSubagents > 0 ||
        bgCounts.runningBgTasks > 0 ||
        isAgyOrchestratorModel(state.model?.model))
    const baseThresholds = isAgyLongRunning ? AGY_LONG_RUNNING_STALL_THRESHOLDS : DEFAULT_STALL_THRESHOLDS
    const thresholds: StallThresholdConfig = { ...baseThresholds, ...deps.options?.resolveThresholds?.(meta) }
    const warnMs = hasRunningTools ? thresholds.withToolWarnMs : thresholds.noToolWarnMs
    const criticalMs = hasRunningTools ? thresholds.withToolCriticalMs : thresholds.noToolCriticalMs
    const silentMs = Math.max(0, nowMs - runtime.lastActivityAtMs)
    const nextLevel: ChatStallLevel = silentMs >= criticalMs ? 'critical' : silentMs >= warnMs ? 'warn' : 'none'
    if (nextLevel === 'none') return

    const dedupeKey = `${chatId}:${turnId}:${nextLevel}`
    if (triggeredKeys.has(dedupeKey)) return
    triggeredKeys.add(dedupeKey)
    runtime.stallLevel = nextLevel
    runtime.stalledSinceMs ??= nowMs
    deps.onStallStateChanged(chatId)

    if (runtime.stallMutedTurnId === turnId) return

    if (enableReadonlyProbe && !hasRunningTools && deps.sendReadonlyProbe !== undefined && isReadonlyStallProbeAllowed(meta)) {
      const probeKey = `${chatId}:${turnId}`
      if (!probedTurns.has(probeKey)) {
        probedTurns.add(probeKey)
        await deps.sendReadonlyProbe(chatId, turnId).catch(err => {
          deps.logger.warn(`stall readonly probe failed (${chatId}): ${(err as Error).message}`)
        })
      }
    }
    if (nextLevel === 'critical' && deps.onTaskStalled !== undefined) {
      deps.onTaskStalled({
        chatId,
        turnId,
        title: meta.title ?? chatId,
        engine: meta.engine,
        projectPath: meta.projectPath ?? meta.cwd,
        ...(meta.worktree?.branch !== undefined ? { branch: meta.worktree.branch } : {}),
        ...(meta.orchestrator !== undefined ? { orchestrator: meta.orchestrator } : {}),
        runningSince: new Date(runtime.runningSinceMs).toISOString(),
        lastActivityAt: new Date(runtime.lastActivityAtMs).toISOString(),
        stalledSince: new Date(runtime.stalledSinceMs).toISOString(),
        silentMs,
        ...(runtime.activeToolSummary !== null ? { activeToolSummary: runtime.activeToolSummary } : {}),
      })
    }
  }

  async function scanOnce(): Promise<void> {
    if (scanning || deps.isStopping()) return
    scanning = true
    try {
      const nowMs = deps.now().getTime()
      const candidateIds = new Set<string>()
      for (const [chatId, state] of deps.knownTurnStates) if (state === 'running') candidateIds.add(chatId)
      for (const [chatId, runtime] of deps.runtimes) if (runtime.runningSinceMs !== null) candidateIds.add(chatId)
      if (!initialDiskScanDone) {
        initialDiskScanDone = true
        const metas = await listChatMetas(deps.root).catch(() => [])
        for (const meta of metas) {
          if (deps.isStopping()) break
          if (meta.closedAt !== undefined || meta.archived === true || candidateIds.has(meta.chatId)) continue
          const inspected = await inspectChat(meta.chatId)
          if (inspected === null || inspected.state.turnState !== 'running') continue
          deps.knownTurnStates.set(meta.chatId, 'running')
          if (!deps.runtimes.has(meta.chatId)) deps.runtimeFor?.(meta.chatId)
          candidateIds.add(meta.chatId)
        }
      }
      for (const chatId of candidateIds) {
        if (deps.isStopping()) break
        await scanOneChat(chatId, nowMs)
      }
    } finally {
      scanning = false
    }
  }

  return {
    start(): void { if (timer === null) { timer = setInterval(() => void scanOnce(), scanIntervalMs); timer.unref?.() } },
    stop(): void { if (timer !== null) { clearInterval(timer); timer = null } },
    scanOnce,
    clearChat(chatId: string): void { pruneTurnKeys(chatId) },
  }
}
